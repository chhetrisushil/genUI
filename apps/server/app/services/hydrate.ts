import type { LocaleContext } from "@genui/i18n";
import { type Blueprint, type CanonicalDataShape, type MCPToolNode, walk } from "@genui/shared";
import type { LoomApp } from "@loom/app";
import { TypedFailure } from "@loom/core";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import { resolveTimeToken } from "../compose/manifest";
import { builtinReshape, builtinToolsFor } from "../compose/reshapers";
import { CanonicalDataShapeSchema } from "../compose/validate";
import { effectRuntime } from "../config";
import { UserFacingError } from "../errors";
import {
  RemapComponentFlow,
  type RemapInput,
  type RemapOutput,
} from "../flows/remap-component/flow";
import {
  type ContextRequirements,
  contextRequirementsOf,
  localeContextArgs,
  needsLocaleContext,
} from "../mcp/context";
import { getLineage, getVersion } from "../store/blueprints";
import { newId } from "../store/db";
import { ensureScript, listToolInfo } from "../wiring";
import { applyOp } from "./blueprints";

// ── executeBlueprint: real-data hydration for bound providers (design §5) ────
// One statically-compiled interpreter walks any blueprint's provider execution
// graphs, invokes the MCP tools (schema-hash pinned, typed schemaDrift), and
// reshapes the raw output into the CanonicalDataShape a widget renders — via the
// built-in reshaper OR a QuickJS reshape script (design §3.2). Like the studio's
// read path this is TRANSIENT — a plain-code walk over the immutable blueprint
// that writes nothing to the event log (hydration is a read, durable only when a
// drift forces repair).

// Late-bound (main.ts) — bind-to-tool runs the remap flow, which needs app.runtime.
let app: LoomApp;
export function bindHydrateApp(a: LoomApp): void {
  app = a;
}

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

/** Bind a widget to a LIVE domain tool: mint a ProviderSpec (a pinned tool node +
 * either the built-in reshaper OR an LLM-authored, sandbox-proven QuickJS reshape
 * script) and apply remap+bind ops, so the widget hydrates from real data. Any
 * tool → any widget. Returns the new head version and whether a script was
 * generated. */
export async function bindToolProvider(input: {
  blueprintId: string;
  nodeId: string;
  toolName: string;
  author: string;
}): Promise<{
  ok: boolean;
  error?: string;
  opaqueHandle?: string;
  versionHash?: string;
  generated?: boolean;
}> {
  const lineage = await getLineage(input.blueprintId);
  if (!lineage) throw new UserFacingError("blueprint not found", 404);
  const head = await getVersion(lineage.headVersion);
  if (!head) throw new UserFacingError("head version missing", 500);

  let widget: Extract<Blueprint["layout"], { kind: "widget" }> | undefined;
  walk(head.layout, (n) => {
    if (n.id === input.nodeId && n.kind === "widget") widget = n;
  });
  if (!widget) throw new UserFacingError(`widget "${input.nodeId}" not found`, 404);
  const componentType = widget.component.name;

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
  // expanded) — the node keeps the unresolved form. The flow samples as `userId`.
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

  const opaqueHandle = `OPQ_${newId("h").split("_")[1]?.slice(0, 8) ?? "x"}`;
  const node: MCPToolNode = {
    stepId: "s0",
    toolName: tool.name,
    toolVersion: "1.0.0",
    toolSchemaHash: tool.schemaHash,
    arguments: rawArgs,
    dependsOn: [],
    idempotent: true,
  };
  const generated = out.reshapeScript !== undefined;
  const spec = {
    opaqueHandle,
    executionGraph: [node],
    // QuickJS carries the reshape SOURCE inline in scriptRef, so it travels with
    // (and is content-addressed by) the blueprint version and survives restarts.
    // Empty ⇒ the built-in reshaper for (terminal tool, widget type).
    reshaping: generated
      ? { engine: "QuickJS" as const, scriptRef: out.reshapeScript as string }
      : { engine: "JSONPath" as const, scriptRef: "" },
    outputShapeHash: "",
    cachePolicy: { ttlSeconds: 30, scope: "principal" as const },
  };

  // Two semantic operations: define the provider, then bind the widget to it.
  const remap = await applyOp({
    blueprintId: input.blueprintId,
    op: { type: "remapProvider", opaqueHandle, spec },
    author: input.author,
  });
  if (!remap.ok) return { ok: false, error: remap.error };
  const bind = await applyOp({
    blueprintId: input.blueprintId,
    op: { type: "bindProvider", nodeId: input.nodeId, opaqueHandle, priority: "P1" },
    author: input.author,
  });
  if (!bind.ok) return { ok: false, error: bind.error };
  return { ok: true, opaqueHandle, versionHash: bind.versionHash, generated };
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

// ── Hydration interpreter ─────────────────────────────────────────────────────

function topoSort(nodes: MCPToolNode[]): MCPToolNode[] {
  const byId = new Map(nodes.map((n) => [n.stepId, n]));
  const state = new Map<string, 0 | 1 | 2>();
  const out: MCPToolNode[] = [];
  const visit = (id: string) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) return; // cycle guard (schema-dag presubmit catches these)
    state.set(id, 1);
    const node = byId.get(id);
    if (node) {
      for (const dep of node.dependsOn) if (byId.has(dep)) visit(dep);
      out.push(node);
    }
    state.set(id, 2);
  };
  for (const n of nodes) visit(n.stepId);
  return out;
}

/** Resolve one argument value: relative-time tokens ($now-7d), {{steps.<id>.output.<path>}}
 * templates from prior node outputs, else passthrough. */
function resolveValue(value: unknown, outputs: Map<string, unknown>, now: Date): unknown {
  if (typeof value !== "string") return value;
  const tmpl = /^\{\{\s*steps\.([^.]+)\.output\.?(.*?)\s*\}\}$/.exec(value);
  if (tmpl) {
    let cur: unknown = outputs.get(tmpl[1]);
    for (const key of tmpl[2].split(".").filter(Boolean)) {
      cur =
        cur !== null && typeof cur === "object" ? (cur as Record<string, unknown>)[key] : undefined;
    }
    return cur;
  }
  return resolveTimeToken(value, now);
}

function resolveArgs(
  node: MCPToolNode,
  outputs: Map<string, unknown>,
  principal: string,
  now: Date,
  locale?: LocaleContext,
  requirements?: ContextRequirements
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node.arguments)) resolved[k] = resolveValue(v, outputs, now);
  resolved.__user = principal; // injected per call, never stored
  // Locale context rides along the same way, and on the same terms: per call,
  // never stored, and ONLY where the tool declared it needs it (PRD §24). A tool
  // that never mentioned locale does not suddenly receive one — an undeclared
  // argument is an error for a strict schema, and silently widening every call
  // is how hydration starts failing for reasons nobody traces to localization.
  if (locale !== undefined && requirements !== undefined && needsLocaleContext(requirements)) {
    Object.assign(resolved, localeContextArgs(requirements, locale));
  }
  return resolved;
}

export interface HydrateResult {
  data: Record<string, CanonicalDataShape>;
  errors: Record<string, string>;
}

/**
 * Hydrate a blueprint version's bound providers with live data. Returns each
 * requested handle → its CanonicalDataShape (or an error). Unbound widgets are
 * not the interpreter's concern — the caller uses sample data for those.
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
  const version = await getVersion(input.versionHash);
  if (!version) throw new UserFacingError("version not found", 404);

  // handle → the component type of the widget it feeds (drives the reshaper).
  const componentByHandle = new Map<string, string>();
  walk(version.layout, (n) => {
    if (n.kind === "widget" && n.binding)
      componentByHandle.set(n.binding.opaqueHandle, n.component.name);
  });
  const targets = (input.handles ?? [...componentByHandle.keys()]).filter(
    (h) => version.providers[h]
  );

  const now = new Date();
  const opts = { label: "authoring-hydrate", ...(input.signal && { signal: input.signal }) };
  const execMcp = (i: unknown) => runtime.invokeTransient(MCP_INVOKE_TOOL_ID, i, opts);
  const execSandbox = (i: unknown) => runtime.invokeTransient(SANDBOX_TOOL_ID, i, opts);

  const data: Record<string, CanonicalDataShape> = {};
  const errors: Record<string, string> = {};

  // Read every tool's declared context requirements once, rather than per node:
  // a dashboard calls the same handful of tools repeatedly.
  const contextByTool = new Map<string, ContextRequirements>();
  if (input.locale !== undefined) {
    for (const tool of await listToolInfo()) {
      contextByTool.set(tool.name, contextRequirementsOf(tool.inputSchema));
    }
  }

  await Promise.all(
    targets.map(async (handle) => {
      const provider = version.providers[handle];
      const componentType = componentByHandle.get(handle) ?? "metric_card";
      try {
        const order = topoSort(provider.executionGraph);
        const outputs = new Map<string, unknown>();
        for (const node of order) {
          const invokeInput = {
            toolName: node.toolName,
            args: resolveArgs(
              node,
              outputs,
              input.principal,
              now,
              input.locale,
              contextByTool.get(node.toolName)
            ),
            expectedSchemaHash: node.toolSchemaHash,
          };
          try {
            outputs.set(node.stepId, await execMcp(invokeInput));
          } catch (err) {
            if (err instanceof TypedFailure && err.channel === "schemaDrift") {
              // Benign pin move: re-run accepting the observed hash (args unchanged).
              const observed = (err.payload as { observedHash: string }).observedHash;
              outputs.set(
                node.stepId,
                await execMcp({ ...invokeInput, expectedSchemaHash: observed })
              );
            } else {
              throw err;
            }
          }
        }
        const last = order[order.length - 1];
        const raw = outputs.get(last.stepId);
        // Reshape: a QuickJS script (content-addressed inline) runs in the sandbox
        // with no ambient I/O; an empty scriptRef uses the built-in reshaper keyed
        // by the terminal tool + the widget's type.
        let shape: unknown;
        if (provider.reshaping.scriptRef) {
          shape = await execSandbox({
            scriptRef: await ensureScript(provider.reshaping.scriptRef),
            input: raw,
          });
        } else {
          shape = builtinReshape(last.toolName, componentType, raw);
          if (shape === undefined)
            throw new Error(`no built-in reshaper for ${last.toolName} → ${componentType}`);
        }
        const parsed = CanonicalDataShapeSchema.safeParse(shape);
        if (!parsed.success) throw new Error("reshaped output failed canonical validation");
        data[handle] = parsed.data as CanonicalDataShape;
      } catch (err) {
        errors[handle] =
          err instanceof TypedFailure
            ? `${err.channel}: ${JSON.stringify(err.payload)}`
            : (err as Error).message;
      }
    })
  );

  return { data, errors };
}
