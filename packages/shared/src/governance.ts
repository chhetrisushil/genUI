/**
 * The presubmit check engine (GenUI Authoring Platform §7). A blueprint version
 * cannot reach production until it passes a machine-checkable gate whose evidence
 * is content-addressed and bound to the artifact (tenet #3). These checks are
 * **pure and isomorphic** — the loom presubmit flow runs them as a deterministic,
 * replayable fan-out, and the authoring client re-uses the same code to preview a
 * report before submitting. IO (listing the live tool registry) happens in the
 * caller and is passed in as a snapshot, keeping the checks a pure function of
 * (blueprint, registry snapshot, client floor).
 */
import { type Blueprint, type LayoutNode, type MCPToolNode, walk } from "./blueprint.js";
import { checkLocalization } from "./governance-localization.js";
import { stableStringify } from "./json.js";

export type CheckStatus = "pass" | "warn" | "fail";

export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
}

export type Verdict = "pass" | "fail";

export interface PresubmitReport {
  versionHash: string;
  checks: CheckResult[];
  verdict: Verdict;
  warnings: number;
  createdAt?: string;
}

/** A point-in-time view of the tool registry, passed in by the caller (server). */
export interface RegistrySnapshot {
  /** Every tool the AUTHOR (elevated) principal can see, with its pinned schema hash. */
  tools: { name: string; schemaHash: string }[];
  /** Tool names a synthetic LEAST-PRIVILEGE principal can see — the subset a
   * production end-user could actually invoke. Absent ⇒ same as `tools`. */
  leastPrivilegeToolNames?: string[];
}

/** What the currently deployed client can render — the vocabulary floor to check against. */
export interface ClientFloor {
  minSdkVersion: string;
  components: { name: string; version: string }[];
}

// ── individual checks (each pure, each returns one CheckResult) ──────────────

function widgets(bp: Blueprint): Extract<LayoutNode, { kind: "widget" }>[] {
  const out: Extract<LayoutNode, { kind: "widget" }>[] = [];
  walk(bp.layout, (n) => {
    if (n.kind === "widget") out.push(n);
  });
  return out;
}

/** DFS cycle detection over a provider's execution graph (by stepId/dependsOn). */
function hasCycle(nodes: MCPToolNode[]): boolean {
  const byId = new Map(nodes.map((n) => [n.stepId, n]));
  const state = new Map<string, 0 | 1 | 2>(); // 0=unseen 1=on-stack 2=done
  const visit = (id: string): boolean => {
    const s = state.get(id);
    if (s === 1) return true;
    if (s === 2) return false;
    state.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(dep) && visit(dep)) return true;
    }
    state.set(id, 2);
    return false;
  };
  return nodes.some((n) => visit(n.stepId));
}

export function checkSchemaDag(bp: Blueprint): CheckResult {
  const id = "schema-dag-integrity";
  const title = "Schema & DAG integrity";
  const problems: string[] = [];
  for (const [handle, provider] of Object.entries(bp.providers)) {
    if (provider.opaqueHandle !== handle) problems.push(`provider "${handle}" handle mismatch`);
    const ids = new Set(provider.executionGraph.map((n) => n.stepId));
    for (const node of provider.executionGraph) {
      for (const dep of node.dependsOn) {
        if (!ids.has(dep))
          problems.push(`${handle}: step "${node.stepId}" depends on unknown "${dep}"`);
      }
    }
    if (hasCycle(provider.executionGraph)) problems.push(`${handle}: execution graph has a cycle`);
  }
  // Every bound widget must resolve to a provider (no dangling handle).
  for (const w of widgets(bp)) {
    if (w.binding && !bp.providers[w.binding.opaqueHandle]) {
      problems.push(`widget "${w.id}" bound to unknown handle "${w.binding.opaqueHandle}"`);
    }
  }
  return problems.length === 0
    ? {
        id,
        title,
        status: "pass",
        detail: "Blueprint schema, provider DAGs, and handle references are consistent.",
      }
    : { id, title, status: "fail", detail: problems.join("; ") };
}

export function checkBindingCompleteness(bp: Blueprint): CheckResult {
  const id = "binding-completeness";
  const title = "Binding completeness";
  const unbound = widgets(bp)
    .filter((w) => !w.binding)
    .map((w) => w.id);
  const referenced = new Set(
    widgets(bp).flatMap((w) => (w.binding ? [w.binding.opaqueHandle] : []))
  );
  const orphanProviders = Object.keys(bp.providers).filter((h) => !referenced.has(h));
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

export function checkPinFreshness(bp: Blueprint, registry: RegistrySnapshot): CheckResult {
  const id = "pin-freshness";
  const title = "Tool pin freshness";
  const byName = new Map(registry.tools.map((t) => [t.name, t.schemaHash]));
  const nodes = Object.values(bp.providers).flatMap((p) => p.executionGraph);
  if (nodes.length === 0)
    return { id, title, status: "pass", detail: "No pinned tools in this blueprint." };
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
    ? { id, title, status: "pass", detail: `${nodes.length} tool pin(s) match the registry.` }
    : { id, title, status: "fail", detail: problems.join("; ") };
}

export function checkRbacFeasibility(bp: Blueprint, registry: RegistrySnapshot): CheckResult {
  const id = "rbac-feasibility";
  const title = "RBAC feasibility (least-privilege)";
  const visible = new Set(registry.leastPrivilegeToolNames ?? registry.tools.map((t) => t.name));
  const nodes = Object.values(bp.providers).flatMap((p) => p.executionGraph);
  if (nodes.length === 0)
    return { id, title, status: "pass", detail: "No tool calls to authorize." };
  // A tool the author can see but a least-privilege production principal cannot is
  // exactly the bug class this check exists for: the author's own preview hydrates,
  // production users get an empty widget.
  const inaccessible = [...new Set(nodes.map((n) => n.toolName))].filter(
    (name) => !visible.has(name)
  );
  return inaccessible.length === 0
    ? {
        id,
        title,
        status: "pass",
        detail: "All referenced tools are invocable by a least-privilege principal.",
      }
    : {
        id,
        title,
        status: "fail",
        detail: `tool(s) not hydratable for production users: ${inaccessible.join(", ")}`,
      };
}

function cmpVersion(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function checkVocabularyFloor(bp: Blueprint, floor: ClientFloor): CheckResult {
  const id = "vocabulary-floor";
  const title = "Vocabulary floor vs client";
  const known = new Map(floor.components.map((c) => [c.name, c.version]));
  const problems: string[] = [];
  if (cmpVersion(bp.vocabularyFloor.minSdkVersion, floor.minSdkVersion) > 0) {
    problems.push(
      `requires SDK ≥ ${bp.vocabularyFloor.minSdkVersion} but the deployed client is ${floor.minSdkVersion}`
    );
  }
  // Derive REQUIRED components from the layout itself (authoritative), not just the
  // declared floor — a widget the client can't render must fail even if undeclared.
  for (const w of widgets(bp)) {
    const clientVersion = known.get(w.component.name);
    if (clientVersion === undefined)
      problems.push(`component "${w.component.name}" is not in the deployed client`);
    else if (cmpVersion(w.component.version, clientVersion) > 0)
      problems.push(
        `component "${w.component.name}" needs v${w.component.version} > client v${clientVersion}`
      );
  }
  return problems.length === 0
    ? { id, title, status: "pass", detail: "All components render on the deployed client floor." }
    : { id, title, status: "fail", detail: problems.join("; ") };
}

/** Longest dependency chain (depth) within one provider's execution graph. */
function graphDepth(nodes: MCPToolNode[]): number {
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

export function checkCostLatency(bp: Blueprint): CheckResult {
  const id = "cost-latency-budget";
  const title = "Cost & latency budget";
  const allNodes = Object.values(bp.providers).flatMap((p) => p.executionGraph);
  const totalCalls = allNodes.length;
  const maxDepth = Math.max(
    0,
    ...Object.values(bp.providers).map((p) => graphDepth(p.executionGraph))
  );
  // Budgets derived from the fan-out shape (placeholder SLOs, TS-10 pending).
  const detail = `${totalCalls} tool call(s), critical-path depth ${maxDepth}`;
  if (totalCalls > 80 || maxDepth > 8)
    return { id, title, status: "fail", detail: `over budget — ${detail}` };
  if (totalCalls > 40 || maxDepth > 5)
    return { id, title, status: "warn", detail: `approaching budget — ${detail}` };
  return { id, title, status: "pass", detail: `within budget — ${detail}` };
}

const SENSITIVE =
  /ssn|social.?security|passwd|password|secret|api.?key|access.?token|credit.?card|card.?number|\bcvv\b|routing.?number/i;

export function checkSensitiveExposure(bp: Blueprint): CheckResult {
  const id = "sensitive-field-exposure";
  const title = "Sensitive-field exposure";
  const hits: string[] = [];
  const scan = (where: string, obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) {
      if (SENSITIVE.test(k)) hits.push(`${where}.${k}`);
      if (typeof v === "string" && SENSITIVE.test(v)) hits.push(`${where}.${k}`);
    }
  };
  for (const w of widgets(bp)) scan(`widget ${w.id}.props`, w.props);
  for (const p of Object.values(bp.providers))
    for (const n of p.executionGraph) scan(`${p.opaqueHandle}.${n.stepId}.args`, n.arguments);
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
export function runChecks(
  bp: Blueprint,
  registry: RegistrySnapshot,
  floor: ClientFloor
): CheckResult[] {
  return [
    checkSchemaDag(bp),
    checkBindingCompleteness(bp),
    checkPinFreshness(bp, registry),
    checkRbacFeasibility(bp, registry),
    checkVocabularyFloor(bp, floor),
    checkCostLatency(bp),
    checkSensitiveExposure(bp),
    checkLocalization(bp),
  ];
}

export function verdictOf(checks: CheckResult[]): Verdict {
  return checks.some((c) => c.status === "fail") ? "fail" : "pass";
}

/** The canonical, hashable projection of a report — the content bound to an approval.
 * Excludes `createdAt` so the evidence identity is the checks + verdict + version. */
export function canonicalReport(report: PresubmitReport): unknown {
  return {
    versionHash: report.versionHash,
    verdict: report.verdict,
    checks: report.checks.map((c) => ({ id: c.id, status: c.status, detail: c.detail })),
  };
}

/** Stable canonical string for hashing (server assigns the actual content address). */
export function canonicalReportString(report: PresubmitReport): string {
  return stableStringify(canonicalReport(report));
}

function short(hash: string): string {
  return hash.length <= 10 ? hash : `${hash.slice(0, 8)}…`;
}
