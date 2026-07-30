import { type Blueprint, type CanonicalDataShape, type MCPToolNode, walk } from "@genui/shared";
import { TypedFailure } from "@loom/core";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { resolveTimeToken } from "../compose/manifest";
import { builtinReshape, builtinToolsFor } from "../compose/reshapers";
import { CanonicalDataShapeSchema } from "../compose/validate";
import { effectRuntime } from "../config";
import { UserFacingError } from "../errors";
import { getLineage, getVersion } from "../store/blueprints";
import { newId } from "../store/db";
import { type ToolInfo, listToolInfo } from "../wiring";
import { applyOp } from "./blueprints";

// ── executeBlueprint: real-data hydration for bound providers (design §5) ────
// One statically-compiled interpreter walks any blueprint's provider execution
// graphs, invokes the MCP tools (schema-hash pinned, typed schemaDrift), and
// reshapes the raw output into the CanonicalDataShape a widget renders. Like the
// studio's read path this is TRANSIENT — a plain-code walk over the immutable
// blueprint that writes nothing to the event log (loom's prescribed pattern:
// hydration is a read, durable only when a drift forces repair).

/** Tools the author can bind a widget of `componentType` to and get live data
 * with zero reshape script (a built-in reshaper exists for the pair). */
export async function compatibleTools(componentType: string): Promise<ToolInfo[]> {
  const names = new Set(builtinToolsFor(componentType));
  const tools = await listToolInfo();
  return tools.filter((t) => names.has(t.name));
}

/** Bind a widget to a LIVE domain tool: mint a ProviderSpec (single pinned tool
 * node + built-in reshaper for the widget's type) and apply remap+bind ops, so
 * the widget now hydrates from real data. Returns the new head version. */
export async function bindToolProvider(input: {
  blueprintId: string;
  nodeId: string;
  toolName: string;
  author: string;
}): Promise<{ ok: boolean; error?: string; opaqueHandle?: string; versionHash?: string }> {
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

  if (!builtinToolsFor(componentType).includes(input.toolName)) {
    throw new UserFacingError(
      `"${input.toolName}" has no built-in reshaper for a ${componentType}`,
      422
    );
  }
  const tool = (await listToolInfo()).find((t) => t.name === input.toolName);
  if (!tool) throw new UserFacingError(`tool "${input.toolName}" not found in the registry`, 404);

  // Seed default arguments from the tool's required fields, using relative-time
  // tokens ($now-90d/$now) that resolve at each hydration — so a time-windowed
  // tool returns data instead of an empty window.
  const required = Array.isArray((tool.inputSchema as { required?: unknown }).required)
    ? ((tool.inputSchema as { required: string[] }).required)
    : [];
  const args: Record<string, unknown> = {};
  if (required.includes("from")) args.from = "$now-90d";
  if (required.includes("to")) args.to = "$now";
  if (required.includes("granularity")) args.granularity = "week";

  const opaqueHandle = `OPQ_${newId("h").split("_")[1]?.slice(0, 8) ?? "x"}`;
  const node: MCPToolNode = {
    stepId: "s0",
    toolName: tool.name,
    toolVersion: "1.0.0",
    toolSchemaHash: tool.schemaHash,
    arguments: args,
    dependsOn: [],
    idempotent: true,
  };
  const spec = {
    opaqueHandle,
    executionGraph: [node],
    reshaping: { engine: "JSONPath" as const, scriptRef: "" }, // empty ⇒ built-in reshaper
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
  return { ok: true, opaqueHandle, versionHash: bind.versionHash };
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
  now: Date
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node.arguments)) resolved[k] = resolveValue(v, outputs, now);
  resolved.__user = principal; // injected per call, never stored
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

  const data: Record<string, CanonicalDataShape> = {};
  const errors: Record<string, string> = {};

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
            args: resolveArgs(node, outputs, input.principal, now),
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
        // Built-in reshaper keyed by the terminal tool + the widget's type. (A
        // QuickJS scriptRef path would sandbox-eval here — deferred; ingestion/
        // bind-to-tool only mint built-in providers.)
        const shape = builtinReshape(last.toolName, componentType, raw);
        if (shape === undefined)
          throw new Error(`no built-in reshaper for ${last.toolName} → ${componentType}`);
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
