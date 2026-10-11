import {
  type Experience,
  type MCPToolNode,
  type SemanticCatalog,
  type SemanticNode,
  providerGraphFindings,
  resolveSurface,
  walk,
} from "@loom-ui/core";
import { checkExperienceLocalization } from "./experience-governance-localization.js";
import type { CheckResult, RegistrySnapshot } from "./governance.js";

// ── The presubmit check engine over an Experience (6.2 / A4a) ────────────────
//
// `governance.ts` retyped for loom-ui's `Experience`, built BESIDE the old and called by nothing
// yet (A4b flips the callers). Pure and isomorphic like the original: the registry snapshot and the
// deployed renderer coverage are passed in by the caller, so each check is a function of its inputs.
//
// A check keeps its id, its title and its pass/warn/fail wording wherever its LOGIC is unchanged
// (binding completeness, pin freshness, rbac, cost/latency, sensitive exposure, localization).
// Where the model changed what is decidable, the check changed with it, on purpose:
//   - schema-dag-integrity: the provider-graph rules now come from loom-ui's `providerGraphFindings`
//     (handle mismatch, duplicate step, unknown dependency, cycle) plus the dangling-binding rule;
//   - vocabulary-floor is REPLACED by renderer-coverage (U7): the old floor's SDK-version compare
//     had no home in loom-ui's `VocabularyFloor{types}` and compared a constant.
//
// Report hashing is unchanged: `canonicalReport` / `canonicalReportString` / `verdictOf` are
// the ones in governance.ts, reused by `runExperienceChecks`' callers.

const semantic = (exp: Experience): SemanticNode[] => {
  const out: SemanticNode[] = [];
  walk(exp.root, (n) => {
    if (n.kind === "semantic") out.push(n);
  });
  return out;
};

/** Every step of every provider, MCP kind only: a registry snapshot lists MCP tools, nothing else. */
function mcpSteps(exp: Experience): MCPToolNode[] {
  return Object.values(exp.providers)
    .flatMap((p) => p.executionGraph)
    .filter((s) => s.kind === undefined);
}

const allSteps = (exp: Experience): MCPToolNode[] =>
  Object.values(exp.providers).flatMap((p) => p.executionGraph);

/** What the pin and rbac checks did not look at, said on a pass so a pass does not read as full coverage. */
const uncheckedNote = (exp: Experience): string => {
  const n = allSteps(exp).length - mcpSteps(exp).length;
  return n === 0 ? "" : ` ${n} non-MCP step(s) not checked (pin/rbac cover MCP tools only).`;
};

// ── schema & DAG ─────────────────────────────────────────────────────────────

export function checkExperienceSchemaDag(exp: Experience): CheckResult {
  const id = "schema-dag-integrity";
  const title = "Schema & DAG integrity";
  const problems: string[] = [];
  const warnings: string[] = [];
  for (const f of providerGraphFindings(exp.providers)) {
    // `provider-template-unknown-step` is a rule the old gate never had: hydration already refuses
    // such a plan at load, but a stored draft may carry one, so it warns here rather than turning
    // a previously passing version into a failing one. Every other finding the old gate also
    // refused (a mismatch, a cycle, an unknown dependency: hydration tolerates the last, the
    // gate never did).
    (f.code === "provider-template-unknown-step" ? warnings : problems).push(f.message);
  }
  // Every bound node must resolve to a provider (no dangling handle).
  for (const w of semantic(exp)) {
    if (w.binding && !exp.providers[w.binding.handle])
      problems.push(`widget "${w.id}" bound to unknown handle "${w.binding.handle}"`);
  }
  if (problems.length > 0) return { id, title, status: "fail", detail: problems.join("; ") };
  if (warnings.length > 0) return { id, title, status: "warn", detail: warnings.join("; ") };
  return {
    id,
    title,
    status: "pass",
    detail: "Blueprint schema, provider DAGs, and handle references are consistent.",
  };
}

// ── binding completeness ─────────────────────────────────────────────────────

export function checkExperienceBindingCompleteness(exp: Experience): CheckResult {
  const id = "binding-completeness";
  const title = "Binding completeness";
  const nodes = semantic(exp);
  // A node bound to a non-hydration projection IS bound; it just has no handle.
  const unbound = nodes.filter((w) => !w.binding && !w.projection).map((w) => w.id);
  const referenced = new Set(nodes.flatMap((w) => (w.binding ? [w.binding.handle] : [])));
  const orphanProviders = Object.keys(exp.providers).filter((h) => !referenced.has(h));
  const notes: string[] = [];
  if (unbound.length > 0)
    notes.push(`${unbound.length} widget(s) have no data binding: ${unbound.join(", ")}`);
  if (orphanProviders.length > 0)
    notes.push(`${orphanProviders.length} orphan provider(s): ${orphanProviders.join(", ")}`);
  return notes.length === 0
    ? {
        id,
        title,
        status: "pass",
        detail: "Every widget is bound and every provider is referenced.",
      }
    : { id, title, status: "warn", detail: notes.join("; ") };
}

// ── tool pins and RBAC (against the registry snapshot) ───────────────────────

const short = (hash: string): string => (hash.length <= 10 ? hash : `${hash.slice(0, 8)}…`);

export function checkExperiencePinFreshness(
  exp: Experience,
  registry: RegistrySnapshot
): CheckResult {
  const id = "pin-freshness";
  const title = "Tool pin freshness";
  const byName = new Map(registry.tools.map((t) => [t.name, t.schemaHash]));
  const nodes = mcpSteps(exp);
  if (nodes.length === 0)
    return {
      id,
      title,
      status: "pass",
      detail: `No pinned tools in this blueprint.${uncheckedNote(exp)}`,
    };
  const problems: string[] = [];
  for (const n of nodes) {
    const live = byName.get(n.toolName);
    if (live === undefined)
      problems.push(`tool "${n.toolName}" is no longer served by the registry`);
    else if (live !== n.toolSchemaHash)
      problems.push(
        `tool "${n.toolName}" schema drifted (pinned ${short(n.toolSchemaHash)}, live ${short(live)})`
      );
  }
  return problems.length === 0
    ? {
        id,
        title,
        status: "pass",
        detail: `${nodes.length} tool pin(s) match the registry.${uncheckedNote(exp)}`,
      }
    : { id, title, status: "fail", detail: problems.join("; ") };
}

export function checkExperienceRbacFeasibility(
  exp: Experience,
  registry: RegistrySnapshot
): CheckResult {
  const id = "rbac-feasibility";
  const title = "RBAC feasibility (least-privilege)";
  const visible = new Set(registry.leastPrivilegeToolNames ?? registry.tools.map((t) => t.name));
  const nodes = mcpSteps(exp);
  if (nodes.length === 0)
    return {
      id,
      title,
      status: "pass",
      detail: `No tool calls to authorize.${uncheckedNote(exp)}`,
    };
  const inaccessible = [...new Set(nodes.map((n) => n.toolName))].filter(
    (name) => !visible.has(name)
  );
  return inaccessible.length === 0
    ? {
        id,
        title,
        status: "pass",
        detail: `All referenced tools are invocable by a least-privilege principal.${uncheckedNote(exp)}`,
      }
    : {
        id,
        title,
        status: "fail",
        detail: `tool(s) not hydratable for production users: ${inaccessible.join(", ")}`,
      };
}

// ── renderer coverage (replaces the vocabulary floor, U7) ────────────────────

/**
 * What the deployed client can draw: the semantic catalogue its nodes are resolved against, the
 * surface they are drawn on, and the widget kinds the deployed renderer registry holds.
 * `kinds` is structural (`{ has }`) so a `Set`, or a thin wrapper over loom's `RendererRegistry`,
 * both fit.
 */
export interface RendererCoverage {
  catalog: SemanticCatalog;
  /** The surface checked; the authoring/public page is `web`. */
  surface?: string;
  kinds: { has(kind: string): boolean };
}

export function checkRendererCoverage(exp: Experience, coverage: RendererCoverage): CheckResult {
  const id = "renderer-coverage";
  const title = "Renderer coverage";
  const surface = coverage.surface ?? "web";
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const n of semantic(exp)) {
    const key = `${n.type}@${n.typeVersion}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const res = resolveSurface(coverage.catalog, n.type, n.typeVersion, surface, n.id);
    if (!res.ok) problems.push(`component "${key}" is not renderable: ${res.finding.message}`);
    else if (!coverage.kinds.has(res.kind))
      problems.push(`component "${key}" needs the "${res.kind}" renderer, which is not deployed`);
  }
  return problems.length === 0
    ? { id, title, status: "pass", detail: "All components render on the deployed client." }
    : { id, title, status: "fail", detail: problems.join("; ") };
}

// ── cost & latency ───────────────────────────────────────────────────────────

/** Longest dependency chain (depth) within one provider's execution graph. */
function graphDepth(nodes: readonly MCPToolNode[]): number {
  const byId = new Map(nodes.map((n) => [n.stepId, n]));
  const memo = new Map<string, number>();
  const depth = (id: string, seen: Set<string>): number => {
    if (memo.has(id)) return memo.get(id) as number;
    if (seen.has(id)) return 0; // cycle guard (reported separately)
    seen.add(id);
    const deps = byId.get(id)?.dependsOn.filter((d) => byId.has(d)) ?? [];
    const d = 1 + deps.reduce((m, dep) => Math.max(m, depth(dep, seen)), 0);
    seen.delete(id);
    memo.set(id, d);
    return d;
  };
  return nodes.reduce((m, n) => Math.max(m, depth(n.stepId, new Set())), 0);
}

export function checkExperienceCostLatency(exp: Experience): CheckResult {
  const id = "cost-latency-budget";
  const title = "Cost & latency budget";
  const totalCalls = allSteps(exp).length;
  const maxDepth = Math.max(
    0,
    ...Object.values(exp.providers).map((p) => graphDepth(p.executionGraph))
  );
  const detail = `${totalCalls} tool call(s), critical-path depth ${maxDepth}`;
  if (totalCalls > 80 || maxDepth > 8)
    return { id, title, status: "fail", detail: `over budget — ${detail}` };
  if (totalCalls > 40 || maxDepth > 5)
    return { id, title, status: "warn", detail: `approaching budget — ${detail}` };
  return { id, title, status: "pass", detail: `within budget — ${detail}` };
}

// ── sensitive-field exposure (a WARN only, U8) ───────────────────────────────

const SENSITIVE =
  /ssn|social.?security|passwd|password|secret|api.?key|access.?token|credit.?card|card.?number|\bcvv\b|routing.?number/i;

export function checkExperienceSensitiveExposure(exp: Experience): CheckResult {
  const id = "sensitive-field-exposure";
  const title = "Sensitive-field exposure";
  const hits: string[] = [];
  const scan = (where: string, obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) {
      if (SENSITIVE.test(k)) hits.push(`${where}.${k}`);
      if (typeof v === "string" && SENSITIVE.test(v)) hits.push(`${where}.${k}`);
    }
  };
  for (const w of semantic(exp)) {
    scan(`widget ${w.id}.props`, w.props);
    // The title lives in `label` now; the old scan read it as `props.title`.
    if (w.label !== undefined && SENSITIVE.test(w.label.fallback))
      hits.push(`widget ${w.id}.props.title`);
  }
  for (const p of Object.values(exp.providers))
    for (const n of p.executionGraph) scan(`${p.handle}.${n.stepId}.args`, n.arguments);
  return hits.length === 0
    ? {
        id,
        title,
        status: "pass",
        detail: "No obviously sensitive field names reach a rendered widget.",
      }
    : {
        id,
        title,
        status: "warn",
        detail: `possible sensitive fields: ${[...new Set(hits)].join(", ")}`,
      };
}

// ── orchestration ────────────────────────────────────────────────────────────

/** Run the full presubmit check set. Order is stable so the report hash is stable. */
export function runExperienceChecks(
  exp: Experience,
  registry: RegistrySnapshot,
  coverage: RendererCoverage
): CheckResult[] {
  return [
    checkExperienceSchemaDag(exp),
    checkExperienceBindingCompleteness(exp),
    checkExperiencePinFreshness(exp, registry),
    checkExperienceRbacFeasibility(exp, registry),
    checkRendererCoverage(exp, coverage),
    checkExperienceCostLatency(exp),
    checkExperienceSensitiveExposure(exp),
    checkExperienceLocalization(exp),
  ];
}
