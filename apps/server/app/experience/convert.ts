// apps/server/app/experience/convert.ts
import type { MessageLike } from "@genui/i18n";
import { isLocalizedValue } from "@genui/i18n";
import type { FilterCatalogue } from "@genui/shared";
import {
  type ContainerNode,
  type Experience,
  type ExperienceNode,
  type Finding,
  type Intent,
  type LocalizedText,
  type MCPToolNode,
  type Operation,
  type ProviderSpec,
  type SemanticNode,
  genesis,
  isContainer,
  normalize,
  orderKeyAfterAll,
  replay,
  walk,
} from "@loom-ui/core";
import { seal } from "@loom-ui/core/log";
import { canonicalJson } from "@loom/core";
import { contentAddress } from "@loom/plugin-content";
import type {
  PlanComponent,
  PlanLayout,
  PlanManifest,
  PlanStep,
  PlanTimeRange,
  PlanView,
  PlanViewKind,
} from "../planner/plan";
import { TYPE_VERSION, catalogFor } from "./catalog";
import { hasBuiltin } from "./reshapers";
import { isLocalizedText, toLocalizedText, toMessageLike } from "./text";

// ── Plan IR (layout + steps) → Experience ───────────────────────────────────
// The mapping the migration (Part G), the planner's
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
// A result with ANY error finding (incl. `unresolved-template`) may still carry an experience;
// callers must not run it without gating. The gate is ONE rule, `blockingFindings` below.
//
// Dropped on purpose: `PlanComponent.actions` (no genUI surface reads it; nothing to carry).

export interface DashboardFields {
  title: MessageLike;
  timeRange?: PlanTimeRange;
  filters?: FilterCatalogue;
  views?: PlanView[];
}

export function fieldsOf(layout: PlanLayout): DashboardFields {
  return {
    title: layout.title,
    ...(layout.timeRange !== undefined && { timeRange: layout.timeRange }),
    ...(layout.filters !== undefined && { filters: layout.filters }),
    ...(layout.views !== undefined && layout.views.length > 0 && { views: layout.views }),
  };
}

/** The error codes that do NOT block a conversion (spec §3.8.6). */
// `provider-template-unknown-step` is loom-ui's (LU-2, `validateExperience`) spelling of the same
// latent legacy bug: a `{{steps.x…}}` naming no step of the provider's graph. The exemption is by
// CODE, so it also covers loom-ui's second variant ("ref exists but does not run before the
// step"). That variant cannot arise from this converter only because the template targets are
// folded into `dependsOn` (`wanted`, below); convert.replace.test.ts pins that invariant.
const NON_BLOCKING_ERRORS: ReadonlySet<string> = new Set([
  "unresolved-template",
  "provider-template-unknown-step",
]);

/**
 * THE gate — the single rule every caller (the planner, the migration G) applies to
 * a conversion's findings: the result is usable iff this returns `[]`. It is every `error`
 * except the spec §3.8.6 exemptions `unresolved-template` / `provider-template-unknown-step` — a latent template bug the legacy row
 * already has (legacy resolved it to `undefined`); the row converts and hydration reports it
 * per load. Warnings never block. Never re-derive this rule at a call site.
 */
export function blockingFindings(findings: readonly Finding[]): Finding[] {
  return findings.filter((f) => f.severity === "error" && !NON_BLOCKING_ERRORS.has(f.code));
}

export interface ConvertInput {
  dashboardId: string;
  ownerId: string;
  layout: PlanLayout;
  manifest: PlanManifest;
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

/**
 * Legacy's dependency template, EXACTLY (`compose/steps.ts` `DEP_TEMPLATE`): a path after
 * `.output` is required. Anything else — including a bare `{{nodes.<id>.output}}` — legacy
 * passes to the tool as a literal string, and so does the converter (`bare-node-template` warn).
 */
const NODE_TEMPLATE = /^\{\{nodes\.([^.}]+)\.output\.(.+)\}\}$/;
/** A string that LOOKS like a node template but is not one legacy resolves. */
const LOOKS_LIKE_NODE_TEMPLATE = /^\{\{nodes\./;

/** `{{nodes.<id>.output.<path>}}` → `{{steps.<id>.output.<path>}}` at every string leaf. */
export function rewriteTemplates(value: unknown): unknown {
  if (typeof value === "string") {
    const m = NODE_TEMPLATE.exec(value);
    return m ? `{{steps.${m[1]}.output.${m[2]}}}` : value;
  }
  if (Array.isArray(value)) return value.map(rewriteTemplates);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteTemplates(v)]));
  return value;
}

/** Whether any string leaf looks like a node template legacy would NOT resolve (passed literally). */
function hasBareTemplate(value: unknown): boolean {
  if (typeof value === "string")
    return LOOKS_LIKE_NODE_TEMPLATE.test(value) && !NODE_TEMPLATE.test(value);
  if (Array.isArray(value)) return value.some(hasBareTemplate);
  if (value !== null && typeof value === "object")
    return Object.values(value).some(hasBareTemplate);
  return false;
}

export function templateTargets(value: unknown, out: Set<string>): void {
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
export function overridableOf(node: PlanStep): string[] {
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

function stepFor(node: PlanStep, dependsOn: string[]): MCPToolNode {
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
  node: PlanStep,
  byId: Map<string, PlanStep>,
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
  const visit = (n: PlanStep): void => {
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
    if (hasBareTemplate(n.params))
      report(
        `bare-node-template|${n.id}`,
        warn(
          "bare-node-template",
          `node "${n.id}": a "{{nodes.…}}" argument without an output path is not a template legacy resolves; it is passed to the tool literally, as legacy did`,
          n.componentId
        )
      );
    const deps: string[] = [];
    const templated = new Set<string>();
    templateTargets(n.params, templated);
    const wanted = new Set([...n.dependsOn, ...templated]);
    for (const dep of [...wanted].sort()) {
      const d = byId.get(dep);
      if (d === undefined) {
        if (templated.has(dep))
          // A template that can never resolve: hydration reports it per load (a BAD path).
          report(
            `unresolved-template|${n.id}|${dep}`,
            err(
              "unresolved-template",
              `node "${n.id}": a template reads "${dep}", which is not a data node of this dashboard; it cannot resolve`,
              n.componentId
            )
          );
        // Only `dependsOn` names it: legacy's selectWaves skips a missing dependency, and
        // nothing reads its output, so the node runs exactly as it did.
        else
          report(
            `dangling-depends-on|${n.id}|${dep}`,
            warn(
              "dangling-depends-on",
              `node "${n.id}" lists "${dep}" in dependsOn, which is not a data node of this dashboard and no template reads; ignored, as legacy did`,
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

/**
 * `toLocalizedText`, reporting what it loses: loom-ui's LocalizedText has no `params`, so a
 * localized value's params are dropped (legacy then shows the raw "Hi {n}") — a warn, never silent.
 */
function localizedOf(
  m: MessageLike,
  where: string,
  nodeId: string,
  findings: Finding[]
): LocalizedText {
  if (isLocalizedValue(m) && m.params !== undefined && Object.keys(m.params).length > 0)
    findings.push(
      warn(
        "localized-params-dropped",
        `${where}: the params of message "${m.key}" (${Object.keys(m.params).join(", ")}) are not carried; its text shows unformatted`,
        nodeId
      )
    );
  return toLocalizedText(m);
}

const ROLES: ReadonlySet<string> = new Set(["what", "why"]);
const PRIORITIES: ReadonlySet<string> = new Set(["P0", "P1", "P2"]);

/** Render definitions injected at serve time from the owner's registry, never stored. */
const INJECTED_CONFIG = new Set(["a2uiView", "a2uiCode"]);
/** Stored `config` key → Experience prop, where the names differ (Decision 7). */
const CONFIG_TO_PROP: Readonly<Record<string, string>> = { a2uiData: "data" };

function propsOf(
  c: PlanComponent,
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
      props[k] = localizedOf(v as MessageLike, `component "${c.id}" text`, c.id, findings);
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
  c: PlanComponent,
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
function bindingOf(c: PlanComponent, findings: Finding[]): NonNullable<SemanticNode["binding"]> {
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
  c: PlanComponent,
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
    ...(c.title !== undefined && {
      label: localizedOf(c.title, `component "${c.id}" title`, c.id, findings),
    }),
    props: propsOf(c, allowed, findings),
    ...(c.opaqueHandle !== undefined && { binding: bindingOf(c, findings) }),
  };
}

/** The readable components and manifest nodes of the input; everything else is a per-row error. */
function readInput(
  input: ConvertInput,
  findings: Finding[]
): { components: PlanComponent[]; nodes: PlanStep[]; views: PlanView[]; handles: Set<string> } {
  const rawComponents: unknown = (input.layout as { components?: unknown }).components;
  const rawNodes: unknown = (input.manifest as { nodes?: unknown } | undefined)?.nodes;
  const rawViews: unknown = (input.layout as { views?: unknown }).views;
  if (!Array.isArray(rawComponents))
    findings.push(err("malformed-layout", `layout "components" is not an array`));
  if (!Array.isArray(rawNodes))
    findings.push(err("malformed-manifest", `manifest "nodes" is not an array`));
  if (rawViews !== undefined && !Array.isArray(rawViews))
    findings.push(err("malformed-layout", `layout "views" is not an array`));
  const components: PlanComponent[] = [];
  for (const c of Array.isArray(rawComponents) ? rawComponents : []) {
    const why = componentProblem(c);
    if (why === undefined) components.push(c as PlanComponent);
    else
      findings.push(
        err(
          "malformed-component",
          `component ${JSON.stringify((c as { id?: unknown })?.id ?? null)}: ${why}`,
          isStr((c as { id?: unknown })?.id) ? (c as { id: string }).id : undefined
        )
      );
  }
  const nodes: PlanStep[] = [];
  // Every handle a stored node names, readable or not: a malformed node is reported once, as
  // itself, not again as an unbound handle on its component.
  const handles = new Set<string>();
  for (const n of Array.isArray(rawNodes) ? rawNodes : []) {
    if (isRecord(n) && isStr(n.outputHandle)) handles.add(n.outputHandle);
    const why = nodeProblem(n);
    if (why === undefined) nodes.push(n as PlanStep);
    else
      findings.push(
        err(
          "malformed-node",
          `manifest node ${JSON.stringify((n as { id?: unknown })?.id ?? null)}: ${why}`
        )
      );
  }
  const views: PlanView[] = [];
  for (const v of Array.isArray(rawViews) ? rawViews : []) {
    if (
      isRecord(v) &&
      isStr(v.id) &&
      isStr(v.kind) &&
      (v.title === undefined || isMessage(v.title))
    )
      views.push(v as unknown as PlanView);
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
 * they are stored (no normalisation — stored rows were normalised by `planToIr`, and later
 * edits are what the legacy web drew) in reading (y, x) order; a flow view's children unplaced,
 * in the ARRAY order `renderStack` draws them. A component whose `viewId` names no declared view
 * is never dropped: it is appended, unplaced, to the first view (`orphan-view-component` warn).
 * With no views every component sits on the root grid, whatever its `viewId` says (as legacy draws it).
 */
function treeOf(
  input: ConvertInput,
  components: PlanComponent[],
  views: PlanView[],
  findings: Finding[]
): ContainerNode {
  const catalog = catalogFor(input.ownerId);
  const byName = new Map(catalog.entries.map((e) => [e.name, e]));
  const allowedFor = (type: string): ReadonlySet<string> => new Set(byName.get(type)?.props ?? []);
  const byReading = (a: PlanComponent, b: PlanComponent) =>
    a.position.y - b.position.y || a.position.x - b.position.x;
  const children = (
    cs: PlanComponent[],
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
  const firstId = (views[0] as PlanView).id;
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
      ...(view.title !== undefined && {
        title: localizedOf(
          view.title,
          `view "${view.id}" title`,
          viewContainerId(view.id),
          findings
        ),
      }),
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
  nodes: PlanStep[],
  bound: ReadonlySet<string>,
  findings: Finding[],
  scripts: Map<string, string>
): Record<string, ProviderSpec> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const providers: Record<string, ProviderSpec> = {};
  const handles = new Map<string, string>();
  const reported = new Set<string>();
  const unbound: PlanStep[] = [];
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
    const n = stack.pop() as PlanStep;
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
  // Each base container's sibling orders as the ops leave them (lazily, from the base), so a
  // node placed into an existing container mints a key AFTER every sibling — never one a base
  // sibling already holds.
  const childOrders = new Map<string, { order: string }[]>();
  const mint = (parentId: string): string => {
    let list = childOrders.get(parentId);
    if (list === undefined) {
      const b = baseNode.get(parentId);
      list = b !== undefined && isContainer(b) ? b.children.map((c) => ({ order: c.order })) : [];
      childOrders.set(parentId, list);
    }
    const order = orderKeyAfterAll(list);
    list.push({ order });
    return order;
  };
  const targetDirection = new Map<string, ContainerNode["direction"]>();
  walk(target, (n) => {
    if (isContainer(n)) targetDirection.set(n.id, n.direction);
  });
  const seen = new Set<string>();
  walk(target, (n, parent) => {
    if (parent === null) return;
    seen.add(n.id);
    const cur = baseNode.get(n.id);
    // Order is meaningful in a flow container (document order); in a grid, placement is.
    const intoFlow = targetDirection.get(parent.id) !== "grid";
    if (cur === undefined) {
      ops.push({
        type: "insertNode",
        parentId: parent.id,
        node: isContainer(n)
          ? { ...n, children: [] }
          : { ...n, order: intoFlow ? n.order : mint(parent.id) },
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
          ops.push({
            type: "moveNode",
            nodeId: child.id,
            newParentId: base.root.id,
            newOrder: mint(base.root.id),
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
    const sameParent = parentOf.get(n.id) === parent.id;
    // REPLACE, under the same id, what no in-place op can express: a new type or type version (a
    // variant checkpoint), or anything that must be CLEARED — loom-ui's setProps merges, setLabel
    // has no clear, and there is no unbind. The replacement keeps its id, parent, sibling order
    // (in a grid) and the target's placement, so pins/variants/share links keyed on it hold.
    const replace =
      cur.type !== n.type ||
      cur.typeVersion !== n.typeVersion ||
      (cur.label !== undefined && n.label === undefined) ||
      Object.keys(cur.props).some((k) => !Object.hasOwn(n.props, k)) ||
      (cur.binding !== undefined && n.binding === undefined);
    if (replace) {
      const order = intoFlow ? n.order : sameParent ? cur.order : mint(parent.id);
      ops.push({ type: "removeNode", nodeId: n.id });
      ops.push({ type: "insertNode", parentId: parent.id, node: { ...n, order } });
      parentOf.set(n.id, parent.id);
      return;
    }
    const moves = !sameParent || (intoFlow && cur.order !== n.order);
    const placement = placementOp(cur, n);
    // A placed node cannot enter a flow container: clear its placement BEFORE the move; a node
    // entering a grid is placed AFTER it.
    if (placement !== undefined && moves && intoFlow) ops.push(placement);
    if (moves)
      ops.push({
        type: "moveNode",
        nodeId: n.id,
        newParentId: parent.id,
        newOrder: intoFlow ? n.order : mint(parent.id),
      });
    if (placement !== undefined && !(moves && intoFlow)) ops.push(placement);
    if (!same(cur.label, n.label) && n.label !== undefined)
      ops.push({ type: "setLabel", nodeId: n.id, label: n.label });
    // Every current key is still present (else: replaced above), so a merge IS the target.
    if (!same(cur.props, n.props)) ops.push({ type: "setProps", nodeId: n.id, patch: n.props });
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
export function diffIr(base: Experience, input: ConvertInput): ConvertResult {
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
export function irToExperience(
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

// ── Experience → plan IR (6.3 D1c: was the 6.1 dual-write bridge) ─────────────────────────
// Nothing writes the legacy `layout`/`manifest` columns any more (D1b). What is left of this half
// is LIVE in two places: the planner's revise prompt shows the model the current dashboard as a
// plan (`planner/genuiPlanner.ts` `planFromExperience`), and the V1 identity proof
// (`store/migrations/legacy/legacyIdentity.ts`, frozen in 6.3 E1 and deleted with the legacy model after X1) re-projects a converted row.
// The refusals below are therefore the planner's too: a dashboard the IR cannot say faithfully is
// not offered to the model as one. It inverts `irToExperience`; what it cannot carry back is a documented loss,
// asserted by roundTrip.test.ts:
// - a component in a NON-grid view has no placement in the Experience (a flow container places
//   nothing), so it is written at `{x: 0, y: <running>, h: 2}`; its `w` is its span. The web
//   (`renderStack`) and TUI draw a flow view in document order, full width, and never read these;
//   two readers do, with a visible effect: codegen (`codegen/generate.ts`, the HTML and React
//   targets' `grid-row` start/span) draws each flow cell 2 rows tall at its running row, and the
//   MCP payload (`mcp/payload.ts` `readingOrder`, y then x) now lists a flow view's widgets in
//   DOCUMENT order rather than by their stored y. Accepted for 6.1: an unplaced cell has no
//   geometry in the Experience to write;
// - `filterable` widens to the step's overridable names (the stored names plus every baked,
//   non-templated param). Behaviour-neutral: legacy's override rule already accepts
//   `key in params || filterable.includes(key)`;
// - `dependsOn` is the step's list: sorted, naming every node a template reads;
// - an unbound component's `priority` is not carried (nothing schedules a component with no
//   handle); it is written as P2;
// - a label, view title or text prop whose key equals its text comes back as the bare string,
//   and a localized value's `params` do not survive (loom-ui's LocalizedText has none; the
//   forward converter warns `localized-params-dropped`);
// - a binding's `sensitivity` has no legacy slot.
// And, by construction, whatever the forward converter normalised with a warn (orphan-view
// components appended UNPLACED to the first view, a bad priority loaded as P1, geometry clamped,
// an invalid role, an undeclared prop, a duplicate handle's later node, an unbound un-inlined
// node) comes back as that normalised value, never as the stored one.
//
// Refused (an `error` finding — callers gate on errors, as for the forward direction): a binding
// with no provider, a QuickJS script the store cannot supply, a reshaper legacy cannot run
// (JSONPath, or a Named ref other than legacy's own `<tool>|<componentType>` built-in), and a
// dependency step with no node of its own whose arguments legacy cannot express. Any other
// dependency step with no node of its own is written as a component-less node — legacy's
// `stillNeeded` shape (legacy's `selectWaves` resolves dependencies by node id).
// Never throws: anything unforeseen is one `convert-failed` error.

/** A kept (component-less) node's componentId and handle prefix: no component id can contain `:`. */
export const KEPT_NODE_PREFIX = "dep:";

/** Experience prop → stored `config` key, where the names differ (the inverse of `CONFIG_TO_PROP`). */
const PROP_TO_CONFIG: Readonly<Record<string, string>> = { data: "a2uiData" };

/**
 * A step reference legacy's `DEP_TEMPLATE` can express: the path after `.output` is required.
 * A `{{steps.…` string that is NOT this (e.g. a bare `{{steps.a.output}}`, which a planner can
 * write) has no legacy form — legacy would pass `{{nodes.a.output}}` to the tool literally — so
 * the node carrying it is refused (`unprojectable-template`), never written.
 */
const STEP_TEMPLATE = /^\{\{steps\.([^.}]+)\.output\.(.+)\}\}$/;
const LOOKS_LIKE_STEP_TEMPLATE = /^\{\{steps\./;

/** The argument paths (dotted, `[i]` for arrays) whose value is a step reference legacy cannot resolve. */
export function unprojectableRefs(value: unknown, at: string, out: string[]): void {
  if (typeof value === "string") {
    if (LOOKS_LIKE_STEP_TEMPLATE.test(value) && !STEP_TEMPLATE.test(value)) out.push(at);
  } else if (Array.isArray(value))
    value.forEach((v, i) => unprojectableRefs(v, `${at}[${i}]`, out));
  else if (value !== null && typeof value === "object")
    for (const [k, v] of Object.entries(value))
      unprojectableRefs(v, at === "" ? k : `${at}.${k}`, out);
}

/** `{{steps.<id>.output.<path>}}` → `{{nodes.<id>.output.<path>}}` at every string leaf (the inverse of `rewriteTemplates`). */
export function unrewriteTemplates(value: unknown): unknown {
  if (typeof value === "string") {
    const m = STEP_TEMPLATE.exec(value);
    return m ? `{{nodes.${m[1]}.output.${m[2]}}}` : value;
  }
  if (Array.isArray(value)) return value.map(unrewriteTemplates);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unrewriteTemplates(v)]));
  return value;
}

/** The view kind a container IS: a grid, a wizard-roled column, or a plain column (a stack). */
function kindOfContainer(c: ContainerNode): PlanViewKind {
  if (c.direction === "grid") return "grid";
  return c.role === WIZARD_ROLE ? "wizard" : "stack";
}
/** A stored kind agrees with the container when they draw the same: the flow kinds form/doc/stack ARE the plain column. */
const agrees = (stored: PlanViewKind, c: ContainerNode): boolean => {
  const is = kindOfContainer(c);
  return stored === is || (is === "stack" && (stored === "form" || stored === "doc"));
};

export interface IrResult {
  layout: PlanLayout;
  manifest: PlanManifest;
  findings: Finding[];
}

/**
 * A semantic node in a section, and whether its placement is relative to that section's grid.
 * `loose`: a root node drawn in the first view (written with no `viewId`, as legacy reads it).
 */
interface Item {
  node: SemanticNode;
  placed: boolean;
  loose?: true;
}

function projectCore(
  exp: Experience,
  fields: DashboardFields,
  scriptSource: (ref: string) => string | undefined
): IrResult {
  const findings: Finding[] = [];
  const components: PlanComponent[] = [];
  const nodes: PlanStep[] = [];
  /** stepId → the step written as that node's own; handles already written. */
  const ownStep = new Map<string, MCPToolNode>();
  /** handle → the component whose node was written for it (legacy has one node per handle). */
  const writtenHandles = new Map<string, SemanticNode>();
  const inlined: { step: MCPToolNode; handle: string }[] = [];

  const writeNode = (n: SemanticNode, binding: NonNullable<SemanticNode["binding"]>): void => {
    // Legacy has one node per handle (`nodeByHandle`); a second binder shares it. The node's
    // `componentType` picks legacy's built-in reshaper, so a binder of ANOTHER type would be fed a
    // value reshaped for the first (an error); a binder of the same type still misses legacy's
    // per-component lookups by `componentId` (authoring view, configure, rebind: a warn).
    const first = writtenHandles.get(binding.handle);
    if (first !== undefined) {
      if (first.type !== n.type)
        findings.push(
          err(
            "shared-handle-type-mismatch",
            `node "${n.id}" (${n.type}) binds ${binding.handle}, which node "${first.id}" (${first.type}) also binds; legacy's one manifest node reshapes for ${first.type} only`,
            n.id
          )
        );
      else
        findings.push(
          warn(
            "shared-handle",
            `node "${n.id}" shares ${binding.handle} with node "${first.id}"; the manifest node is "${first.id}"'s, so legacy's per-component lookups do not see "${n.id}"`,
            n.id
          )
        );
      return;
    }
    writtenHandles.set(binding.handle, n);
    const spec = exp.providers[binding.handle];
    if (spec === undefined) {
      findings.push(
        err("unknown-handle", `node "${n.id}" binds ${binding.handle}, which has no provider`, n.id)
      );
      return;
    }
    // The node's own step is LAST (`providerFor`); the rest are its inlined dependencies.
    const own = spec.executionGraph[spec.executionGraph.length - 1];
    if (own === undefined) {
      findings.push(
        err("empty-provider", `provider ${binding.handle} has an empty execution graph`, n.id)
      );
      return;
    }
    let reshape: PlanStep["reshape"] | undefined;
    let reshaperOnly = false;
    const { engine, scriptRef } = spec.reshaping;
    if (engine === "QuickJS") {
      const script = scriptSource(scriptRef);
      if (script === undefined)
        findings.push(
          err("script-missing", `provider ${binding.handle}: no source for ${scriptRef}`, n.id)
        );
      else reshape = { script };
    } else if (engine === "Named" && scriptRef === `${own.toolName}|${n.type}`) reshape = {};
    else {
      reshaperOnly = true;
      findings.push(
        err(
          "unprojectable-reshaper",
          `provider ${binding.handle}: a ${engine} reshaper "${scriptRef}" has no legacy form (legacy runs a script, or the built-in for ${own.toolName}|${n.type})`,
          n.id
        )
      );
    }
    const bad: string[] = [];
    unprojectableRefs(own.arguments, "", bad);
    for (const arg of bad)
      findings.push(
        err(
          "unprojectable-template",
          `node "${own.stepId}": argument "${arg}" is a step reference with no output path, which legacy cannot resolve (it would pass it to the tool literally); the node is not written`,
          n.id
        )
      );
    if (bad.length > 0) return;
    if (reshape === undefined) {
      // The node itself cannot be written (a reshaper the columns cannot say), but its inlined
      // dependencies must still reach the dependency checks below: an early return here would let
      // a changed dependency step pass unseen under a lifted `unprojectable-reshaper`.
      if (reshaperOnly)
        for (const step of spec.executionGraph.slice(0, -1))
          inlined.push({ step, handle: binding.handle });
      return;
    }
    if (ownStep.has(own.stepId)) {
      findings.push(
        err(
          "duplicate-step-id",
          `provider ${binding.handle}: step "${own.stepId}" is already another handle's own node`,
          n.id
        )
      );
      return;
    }
    ownStep.set(own.stepId, own);
    for (const step of spec.executionGraph.slice(0, -1))
      inlined.push({ step, handle: binding.handle });
    nodes.push({
      id: own.stepId,
      componentId: n.id,
      componentType: n.type,
      outputHandle: binding.handle,
      tool: own.toolName,
      params: unrewriteTemplates(own.arguments) as Record<string, unknown>,
      dependsOn: [...own.dependsOn],
      expectedSchemaHash: own.toolSchemaHash,
      reshape,
      priority: binding.priority,
      ...(own.overridable !== undefined &&
        own.overridable.length > 0 && { filterable: [...own.overridable] }),
    });
  };

  const emit = (
    n: SemanticNode,
    viewId: string | undefined,
    x: number,
    y: number,
    h: number
  ): void => {
    const { role: rawRole, ...rest } = n.props as { role?: unknown } & Record<string, unknown>;
    // The forward rule, mirrored: a role other than what/why is dropped with a warn.
    let role: "what" | "why" | undefined;
    if (rawRole !== undefined) {
      if (ROLES.has(rawRole as string)) role = rawRole as "what" | "why";
      else
        findings.push(
          warn(
            "invalid-role",
            `node "${n.id}": role ${JSON.stringify(rawRole)} is not "what" or "why"; dropped`,
            n.id
          )
        );
    }
    const config = Object.fromEntries(
      Object.entries(rest).map(([k, v]) => [
        PROP_TO_CONFIG[k] ?? k,
        k === "text" && isLocalizedText(v) ? toMessageLike(v) : v,
      ])
    );
    components.push({
      id: n.id,
      type: n.type,
      ...(n.label !== undefined && { title: toMessageLike(n.label) }),
      ...(role !== undefined && { role }),
      position: { x, y, w: n.span, h },
      ...(viewId !== undefined && { viewId }),
      ...(n.binding !== undefined && { opaqueHandle: n.binding.handle }),
      priority: n.binding?.priority ?? "P2",
      config,
    });
    if (n.binding !== undefined) writeNode(n, n.binding);
  };

  /**
   * One section (a view, or the implicit root grid): a grid section keeps each placed node where
   * it is; everything unplaced (a flow section's nodes, an orphan appended to a grid, a node
   * flattened out of a nested container) is stacked, in document order, below the placed content.
   */
  const section = (items: Item[], viewId: string | undefined, grid: boolean): void => {
    let bottom = 0;
    if (grid)
      for (const { node, placed } of items)
        if (placed && node.row !== undefined)
          bottom = Math.max(bottom, node.row - 1 + (node.rowSpan ?? 1));
    for (const { node, placed, loose } of items) {
      const into = loose ? undefined : viewId;
      if (grid && placed && node.row !== undefined)
        emit(node, into, (node.column ?? 1) - 1, node.row - 1, node.rowSpan ?? 1);
      else {
        const h = node.rowSpan ?? 2;
        emit(node, into, grid && placed ? (node.column ?? 1) - 1 : 0, bottom, h);
        bottom += h;
      }
    }
  };

  /** A section's semantic nodes in document order; a nested container is flattened (warn). */
  const itemsOf = (children: ExperienceNode[]): Item[] => {
    const items: Item[] = [];
    for (const child of children) {
      if (child.kind === "semantic") {
        items.push({ node: child, placed: true });
        continue;
      }
      findings.push(
        warn(
          "nested-container",
          `container "${child.id}" nests deeper than a view; its nodes are flattened into the view, unplaced`,
          child.id
        )
      );
      walk(child, (d) => {
        if (d.kind === "semantic") items.push({ node: d, placed: false });
      });
    }
    return items;
  };

  const root = normalize(exp.root);
  const views: PlanView[] = [];
  if (!isContainer(root)) section([{ node: root, placed: true }], undefined, true);
  else {
    const loose = root.children.filter((c): c is SemanticNode => c.kind === "semantic");
    const containers = root.children.filter(isContainer);
    if (containers.length === 0)
      section(
        loose.map((node) => ({ node, placed: true })),
        undefined,
        true
      );
    else
      for (const n of loose)
        findings.push(
          warn(
            "root-node-in-first-view",
            `node "${n.id}" sits on the root beside views; legacy draws it in the first view, so it is written below that view's content`,
            n.id
          )
        );
    const stored = new Map((fields.views ?? []).map((v) => [v.id, v]));
    for (const c of containers) {
      const viewId = c.id.startsWith(VIEW_PREFIX) ? c.id.slice(VIEW_PREFIX.length) : c.id;
      const was = stored.get(viewId);
      let kind = kindOfContainer(c);
      if (was !== undefined) {
        if (agrees(was.kind, c)) kind = was.kind;
        else
          findings.push(
            warn(
              "view-kind-mismatch",
              `view "${viewId}" is stored as ${was.kind} but its container draws as ${kind}; written as ${kind}`,
              c.id
            )
          );
      }
      views.push({
        id: viewId,
        kind,
        ...(c.title !== undefined && { title: toMessageLike(c.title) }),
      });
      const items = itemsOf(c.children);
      // Root nodes beside views join the FIRST view (where legacy draws a component with no
      // `viewId`), unplaced — so below its placed content, never over it.
      if (c === containers[0])
        for (const node of loose) items.push({ node, placed: false, loose: true });
      section(items, viewId, c.direction === "grid");
    }
  }

  // Every inlined dependency must be some manifest node: legacy runs dependencies by node id. A
  // step no bound node owns (its widget was removed, or a legacy row kept it that way) is written
  // as a COMPONENT-LESS node — legacy's own `stillNeeded` shape (applyOpsToArtifacts keeps a
  // removed widget's node while a dependent reads it): the id, tool, arguments, pin and
  // dependencies legacy runs it by. Its handle is its own (`dep:<id>`, never a bound one — no
  // component requests it), and it has no widget of its own: `componentType` and `reshape` are
  // read only for a node some component requests, which this one never is. The forward converter
  // reads such a node back as the same inlined step. Only a step legacy cannot express — an
  // argument that is a step reference with no path — stays an error.
  const handlesInUse = new Set(nodes.map((n) => n.outputHandle));
  const reported = new Set<string>();
  for (const { step, handle } of inlined) {
    if (reported.has(step.stepId)) continue;
    const own = ownStep.get(step.stepId);
    if (own === undefined) {
      reported.add(step.stepId);
      const bad: string[] = [];
      unprojectableRefs(step.arguments, "", bad);
      if (bad.length > 0) {
        findings.push(
          err(
            "dependency-not-projected",
            `provider ${handle} depends on step "${step.stepId}", which no bound node owns, and its argument "${bad[0]}" is a step reference legacy cannot express; the legacy manifest would dangle`
          )
        );
        continue;
      }
      let depHandle = `${KEPT_NODE_PREFIX}${step.stepId}`;
      while (handlesInUse.has(depHandle)) depHandle = `${depHandle}_`;
      handlesInUse.add(depHandle);
      ownStep.set(step.stepId, step);
      nodes.push({
        id: step.stepId,
        // Reserved (`:` is outside the component-id alphabet): readers index nodes by
        // componentId (authoringView, irToPlan), so a kept node must never share a
        // live widget's id — a planner's step ids need not be its node ids.
        componentId: `${KEPT_NODE_PREFIX}${step.stepId}`,
        componentType: "",
        outputHandle: depHandle,
        tool: step.toolName,
        params: unrewriteTemplates(step.arguments) as Record<string, unknown>,
        dependsOn: [...step.dependsOn],
        expectedSchemaHash: step.toolSchemaHash,
        reshape: {},
        priority: "P2",
        ...(step.overridable !== undefined &&
          step.overridable.length > 0 && { filterable: [...step.overridable] }),
      });
    } else if (canonicalJson(own) !== canonicalJson(step)) {
      reported.add(step.stepId);
      findings.push(
        warn(
          "inlined-step-diverged",
          `provider ${handle} inlines step "${step.stepId}" differently from its own provider; legacy runs the node once, as its own provider has it`
        )
      );
    }
  }

  return {
    layout: {
      blueprintId: exp.experienceId,
      title: fields.title,
      components,
      ...(views.length > 0 && { views }),
      ...(fields.timeRange !== undefined && { timeRange: fields.timeRange }),
      ...(fields.filters !== undefined && { filters: fields.filters }),
    },
    manifest: { nodes },
    findings,
  };
}

/**
 * The plan IR (`layout` + `manifest`) an Experience projects to. `fields`
 * carries what the Experience has no slot for (title, time range, filter catalogue, the stored
 * view kinds); `scriptSource` resolves a QuickJS `scriptRef` from the content store. Never throws;
 * callers gate on error findings (see the header above).
 */
export function experienceToIr(
  exp: Experience,
  fields: DashboardFields,
  scriptSource: (ref: string) => string | undefined
): IrResult {
  try {
    return projectCore(exp, fields, scriptSource);
  } catch (e) {
    return {
      layout: {
        blueprintId: String((exp as { experienceId?: unknown } | null)?.experienceId ?? ""),
        title: (fields as DashboardFields | null)?.title ?? "",
        components: [],
      },
      manifest: { nodes: [] },
      findings: [failed(e)],
    };
  }
}
