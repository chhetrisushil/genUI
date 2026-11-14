import type { LocaleContext } from "@genui/i18n";
import type { CanonicalDataShape } from "@genui/shared";
import type { LoomApp } from "@loomwork/app";
import { contentAddress } from "@loomwork/plugin-content";
import { type Experience, type MCPToolNode, type ProviderSpec, walk } from "@loomwork/ui-core";
import { builtinKey } from "../authoring/provider";
import { effectRuntime } from "../config";
import { UserFacingError } from "../errors";
import { builtinToolsFor } from "../experience/reshapers";
import {
  RemapComponentFlow,
  type RemapInput,
  type RemapOutput,
} from "../flows/remap-component/flow";
import { serveDashboard } from "../hydrate/split";
import { resolveTimeToken } from "../hydrate/timeTokens";
import { createToolFacts } from "../hydrate/toolFacts";
import { getAuthoringVersion } from "../store/authoringVersions";
import { getLineage } from "../store/blueprintLineage";
import { newId } from "../store/db";
import { listToolInfo, scripts } from "../wiring";
import { loadHead } from "./authoringBlueprints";
import { applyOp } from "./authoringBlueprints";

// ── Authoring hydration (design §5) — over loom-ui's provider interpreter ────
// Slice 6.2 / A4b: authoring used to carry a SECOND copy of the transient interpreter (topoSort,
// `resolveValue`, `$now`, the schemaDrift retry, the built-in reshape or QuickJS). It now runs
// providers through the same `serveHandles` the dashboards use (`hydrate/split.ts`
// `serveDashboard`), under the caller's principal, TRANSIENT and read-only: it writes nothing to
// the event log and never repairs (an authoring draft has no head to repair; input drift is
// reported and proceeds). One interpreter, so a provider means the same thing in both worlds.
//
// BEHAVIOUR CHANGE: a non-empty `outputShapeHash` on a provider is now an ENFORCED shape check
// (the old interpreter never read it). Authoring writes `""` + `outputCheck: "contract"` (the
// widget's own contract is the check), so only a migrated/hand-written provider carrying a stale
// or garbage hash starts failing at load — with `output-shape-mismatch`, never silently.

// Late-bound (main.ts) — bind-to-tool runs the remap flow, which needs app.runtime.
let app: LoomApp;
export function bindHydrateApp(a: LoomApp): void {
  app = a;
}

const readToolFacts = createToolFacts(listToolInfo);

export interface CompatibleTool {
  name: string;
  description: string;
  /** True ⇒ a built-in reshaper covers (tool, widget) — instant, no LLM. Else a
   * reshape script is authored (QuickJS) when the widget is bound. */
  builtin: boolean;
}

/** All tools an author can bind a widget of `componentType` to. Built-in pairs
 * hydrate instantly; the rest bind via an LLM-authored, sandbox-proven reshape. */
export async function compatibleTools(componentType: string): Promise<CompatibleTool[]> {
  const builtin = new Set(builtinToolsFor(componentType));
  const tools = await listToolInfo();
  return tools
    .map((t) => ({ name: t.name, description: t.description, builtin: builtin.has(t.name) }))
    .sort((a, b) => (a.builtin === b.builtin ? a.name.localeCompare(b.name) : a.builtin ? -1 : 1));
}

/** The provider a bind-to-tool writes: one pinned tool step, reshaped by a built-in or a script. */
export function toolProviderSpec(input: {
  handle: string;
  tool: { name: string; schemaHash: string };
  componentType: string;
  /** The tool's arguments, stored UNRESOLVED (relative-time tokens resolve at each load). */
  args: Record<string, unknown>;
  /** The content address of the reshape script, or undefined for the built-in reshaper. */
  scriptRef?: string;
}): ProviderSpec {
  const step: MCPToolNode = {
    stepId: "s0",
    toolName: input.tool.name,
    toolVersion: "1.0.0",
    toolSchemaHash: input.tool.schemaHash,
    arguments: input.args,
    dependsOn: [],
    idempotent: true,
  };
  return {
    handle: input.handle,
    executionGraph: [step],
    reshaping:
      input.scriptRef !== undefined
        ? { engine: "QuickJS", scriptRef: input.scriptRef }
        : { engine: "Named", scriptRef: builtinKey(input.tool.name, input.componentType) },
    outputShapeHash: "",
    outputCheck: "contract",
    cachePolicy: { ttlSeconds: 30, scope: "principal" },
  };
}

/** Bind a widget to a LIVE domain tool: mint a ProviderSpec (a pinned tool node +
 * either the built-in reshaper OR an LLM-authored, sandbox-proven QuickJS reshape
 * script, content-addressed) and apply remapProvider + bindProvider, so the widget hydrates
 * from real data. Any tool → any widget. Returns the new head version and whether a script
 * was generated. */
export async function bindToolProvider(input: {
  blueprintId: string;
  nodeId: string;
  toolName: string;
  author: string;
}): Promise<{
  ok: boolean;
  error?: string;
  handle?: string;
  versionHash?: string;
  generated?: boolean;
}> {
  const { head } = await loadHead(input.blueprintId);

  let componentType: string | undefined;
  walk(head.root, (n) => {
    if (n.id === input.nodeId && n.kind === "semantic") componentType = n.type;
  });
  if (componentType === undefined)
    throw new UserFacingError(`widget "${input.nodeId}" not found`, 404);

  const tool = (await listToolInfo()).find((t) => t.name === input.toolName);
  if (!tool) throw new UserFacingError(`tool "${input.toolName}" not found in the registry`, 404);

  // Seed default arguments from the tool's required fields, using relative-time
  // tokens ($now-90d/$now) that resolve at each hydration — so a time-windowed
  // tool returns data instead of an empty window. Stored UNRESOLVED on the node.
  const required = Array.isArray((tool.inputSchema as { required?: unknown }).required)
    ? (tool.inputSchema as { required: string[] }).required
    : [];
  const rawArgs: Record<string, unknown> = {};
  if (required.includes("from")) rawArgs.from = "$now-90d";
  if (required.includes("to")) rawArgs.to = "$now";
  if (required.includes("granularity")) rawArgs.granularity = "week";

  // Resolve args for the one-shot sample the remap flow takes now (time tokens
  // expanded) — the node keeps the unresolved form. The flow samples as the author.
  const now = new Date();
  const sampleArgs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs)) sampleArgs[k] = resolveTimeToken(v, now);

  // Reuse the studio's no-code remap: try the built-in reshaper, else the LLM
  // authors a reshape script PROVEN in the sandbox against the widget's canonical
  // contract. `reshapeScript` present ⇒ QuickJS provider; absent ⇒ built-in.
  const remapInput: RemapInput = {
    tool: tool.name,
    componentType,
    expectedSchemaHash: tool.schemaHash,
    args: sampleArgs,
    userId: input.author,
    ownerId: input.author,
  };
  const out = await runFlow<RemapOutput>(RemapComponentFlow, remapInput, "authoring-remap");
  if (!out.ok)
    return { ok: false, error: out.error ?? `couldn't map ${tool.name} to a ${componentType}` };

  const handle = `OPQ_${newId("h").split("_")[1]?.slice(0, 8) ?? "x"}`;
  // The script is content-addressed: the SOURCE goes to the content store first (a version must
  // never be written before a script its provider runs), the provider names its address.
  const generated = out.reshapeScript !== undefined;
  let scriptRef: string | undefined;
  if (out.reshapeScript !== undefined) {
    const bytes = new TextEncoder().encode(out.reshapeScript);
    scriptRef = (await scripts.put(bytes)).__loomContent;
    if (scriptRef !== contentAddress(bytes))
      throw new Error("the content store addressed the script unexpectedly");
  }
  const spec = toolProviderSpec({
    handle,
    tool,
    componentType,
    args: rawArgs,
    ...(scriptRef !== undefined && { scriptRef }),
  });

  // Two semantic operations: define the provider, then bind the widget to it.
  const remap = await applyOp({
    blueprintId: input.blueprintId,
    op: { type: "remapProvider", handle, spec },
    author: input.author,
  });
  if (!remap.ok) return { ok: false, error: remap.error ?? "remap failed" };
  const bind = await applyOp({
    blueprintId: input.blueprintId,
    op: { type: "bindProvider", nodeId: input.nodeId, handle, priority: "P1" },
    author: input.author,
  });
  if (!bind.ok) return { ok: false, error: bind.error ?? "bind failed" };
  return {
    ok: true,
    handle,
    ...(bind.versionHash !== undefined && { versionHash: bind.versionHash }),
    generated,
  };
}

/** Run a registered flow to completion via the runtime and read its output. */
async function runFlow<O>(flow: unknown, input: unknown, prefix: string): Promise<O> {
  if (!app) throw new UserFacingError("app runtime not initialized", 500);
  const executionId = `${prefix}-${newId("exec")}`;
  const handle = await app.runtime.start(
    flow as Parameters<LoomApp["runtime"]["start"]>[0],
    input,
    { executionId }
  );
  const state = await handle.waitForCompletion();
  return state.variables._output as O;
}

export interface HydrateResult {
  data: Record<string, CanonicalDataShape>;
  errors: Record<string, string>;
}

/** The handles a node of `exp` binds, in tree-walk order. */
export function boundHandles(exp: Experience): string[] {
  const out: string[] = [];
  walk(exp.root, (n) => {
    if (n.kind === "semantic" && n.binding && !out.includes(n.binding.handle))
      out.push(n.binding.handle);
  });
  return out;
}

/**
 * Hydrate an authoring version's bound providers with live data under `principal`. Returns each
 * requested handle → its CanonicalDataShape (or an error). Unbound widgets are not the
 * interpreter's concern — the caller uses sample data for those. A handle with no provider is
 * left out (it was never hydratable).
 */
export async function hydrateBlueprint(input: {
  versionHash: string;
  principal: string;
  handles?: string[];
  signal?: AbortSignal;
  /** The reader, for tools that declared they need to know (PRD §24). */
  locale?: LocaleContext;
}): Promise<HydrateResult> {
  const runtime = effectRuntime;
  if (!runtime) throw new UserFacingError("effect runtime not initialized", 500);
  const version = await getAuthoringVersion(input.versionHash);
  if (!version) throw new UserFacingError("version not found", 404);
  const owner = (await getLineage(version.experienceId))?.ownerId ?? input.principal;

  const wanted = input.handles ?? boundHandles(version);
  const targets = [...new Set(wanted)].filter((h) => Object.hasOwn(version.providers, h));
  const data: Record<string, CanonicalDataShape> = {};
  const errors: Record<string, string> = {};
  if (targets.length === 0) return { data, errors };

  const served = await serveDashboard({
    experience: version,
    ownerId: owner,
    viewerId: input.principal,
    ...(input.locale !== undefined && { locale: input.locale }),
    readOnly: true,
    invoker: runtime,
    now: new Date(),
    ...(await readToolFacts()),
    body: { requests: targets.map((h) => ({ componentId: h, opaqueHandle: h, priority: "P1" })) },
  });
  targets.forEach((handle, i) => {
    const r = served.results[i];
    if (r === undefined) errors[handle] = "no result";
    else if (r.state === "ready") data[handle] = r.value as CanonicalDataShape;
    else if (r.state === "empty") return;
    else errors[handle] = `${r.finding.code}: ${r.finding.message}`;
  });
  return { data, errors };
}
