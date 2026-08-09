import { TypedFailure } from "@loom/core";
import type { EffectRuntime } from "@loom/effect-runtime";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import { resolveParams, selectWaves } from "../compose/manifest";
import { builtinReshape } from "../compose/reshapers";
import { CanonicalDataShapeSchema } from "../compose/validate";
import { effectRuntime } from "../config";
import type { HydrateInput, HydrateOutput, NodeResult } from "../flows/hydrate-blueprint/flow";
import { OUTPUT_CEILING_MESSAGE, ensureScript, isOutputCeiling } from "../wiring";

// ── Transient (non-durable) hydration ────────────────────────────────────────
// Hydration is a READ: it walks the immutable manifest DAG, fetches live data,
// and returns it. It mutates nothing and is safe to retry, so it must NOT be a
// durable loom run — running one appended a STEP_STARTED/STEP_COMPLETED pair per
// node to the event log on EVERY dashboard open. This is loom's own prescribed
// pattern (DE-series eval / ADR 0065): "the P0 hydration path is not a loom run
// — a transient interpreter walks the manifest in plain code; the determinism
// boundary is crossed only when something durable happens (drift → repair)."
//
// We invoke the SAME registered effects the durable flow used — `mcp.invoke`
// (schema-hash pins, typed schemaDrift) and `sandbox.eval` (reshape) — via
// loom's supported `EffectRuntime.invokeTransient` (ADR 0066): a one-shot call
// that runs the normal effect-local middleware (retry, authz) but starts no
// execution and writes nothing to the event log (emit is dropped by
// construction). Output is byte-identical in shape to HydrateBlueprintFlow, so
// the caller's drift-repair branch (which IS durable) is unchanged.

const CONCURRENCY = 4; // matches the durable flow's fanout$ limit

/** Concurrency-limited map (mirrors fanout$'s bounded parallelism). */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, i: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function transientHydrate(
  input: HydrateInput,
  range?: { fromIso: string; toIso: string },
  signal?: AbortSignal
): Promise<HydrateOutput> {
  const runtime: EffectRuntime | undefined = effectRuntime;
  if (runtime === undefined) throw new Error("effect runtime not initialized");
  const opts = { label: "hydrate", ...(signal !== undefined && { signal }) };
  const execMcp = (i: unknown) => runtime.invokeTransient(MCP_INVOKE_TOOL_ID, i, opts);
  const execSandbox = (i: unknown) => runtime.invokeTransient(SANDBOX_TOOL_ID, i, opts);

  const now = new Date(input.nowIso);
  const manifest = { nodes: input.nodes };
  const waves = selectWaves(
    manifest,
    input.nodes.map((n) => n.outputHandle)
  );

  const raw = new Map<string, unknown>();
  const nodeError = new Map<string, string>();
  const inputDrift: HydrateOutput["inputDrift"] = [];

  // ── Fetch (topo waves; per-node isolation so one drifted node doesn't abort
  // the wave — the transient path has no recorded frames to substitute, so we
  // handle each node independently rather than the flow's batch-then-rewalk). ──
  // A widget's own filters layer over the dashboard's: both are legitimate for
  // that node, and the more specific control is the one the viewer touched last.
  const overridesFor = (componentId: string): Record<string, unknown> | undefined => {
    const own = input.componentParamOverrides?.[componentId];
    if (own === undefined) return input.paramOverrides;
    return { ...input.paramOverrides, ...own };
  };

  for (const wave of waves) {
    await mapLimit(wave, CONCURRENCY, async (node) => {
      const invokeInput = {
        toolName: node.tool,
        args: resolveParams(node, raw, input.userId, now, range, overridesFor(node.componentId)),
        expectedSchemaHash: node.expectedSchemaHash,
      };
      try {
        raw.set(node.id, await execMcp(invokeInput));
      } catch (err) {
        if (err instanceof TypedFailure && err.channel === "schemaDrift") {
          const payload = err.payload as { observedHash: string };
          inputDrift.push({
            nodeId: node.id,
            tool: node.tool,
            expectedSchemaHash: node.expectedSchemaHash,
            observedHash: payload.observedHash,
          });
          // Benign pin move: re-run accepting the observed hash (args unchanged).
          raw.set(
            node.id,
            await execMcp({ ...invokeInput, expectedSchemaHash: payload.observedHash })
          );
        } else if (err instanceof TypedFailure) {
          nodeError.set(node.id, `${err.channel}: ${JSON.stringify(err.payload)}`);
        } else {
          nodeError.set(node.id, String(err));
        }
      }
    });
  }

  // ── Reshape: script nodes in the sandbox, built-in nodes inline; then gate
  // through the canonical schema. (Identical to HydrateBlueprintFlow.) ──
  const fetched = input.nodes.filter((n) => raw.has(n.id));
  const results: NodeResult[] = [];
  const reshapeDrift: HydrateOutput["reshapeDrift"] = [];

  const scriptNodes = fetched.filter((n) => n.reshape.script);
  const scriptShapedById = new Map<string, unknown>();
  if (scriptNodes.length > 0) {
    const scriptInputs = await Promise.all(
      scriptNodes.map(async (node) => ({
        scriptRef: await ensureScript(node.reshape.script as string),
        input: raw.get(node.id),
      }))
    );
    await mapLimit(scriptNodes, CONCURRENCY, async (node, i) => {
      try {
        scriptShapedById.set(node.id, await execSandbox(scriptInputs[i]));
      } catch (evalErr) {
        // An output overrun is a ceiling, not drift: repairing it would re-author
        // the same correct script every open. Report it instead.
        if (isOutputCeiling(evalErr)) {
          nodeError.set(node.id, OUTPUT_CEILING_MESSAGE);
          return;
        }
        reshapeDrift.push({
          nodeId: node.id,
          tool: node.tool,
          oldScript: node.reshape.script ?? "",
          rawSample: raw.get(node.id),
          error:
            evalErr instanceof TypedFailure
              ? `${evalErr.channel}: ${JSON.stringify(evalErr.payload)}`
              : String(evalErr),
        });
      }
    });
  }

  const shaped: unknown[] = fetched.map((node) => {
    if (node.reshape.script) return scriptShapedById.get(node.id);
    try {
      const built = builtinReshape(node.tool, node.componentType, raw.get(node.id));
      if (built === undefined)
        throw new Error(`no built-in reshaper for ${node.tool} → ${node.componentType}`);
      return built;
    } catch (e) {
      reshapeDrift.push({
        nodeId: node.id,
        tool: node.tool,
        oldScript: "",
        rawSample: raw.get(node.id),
        error: String(e),
      });
      return undefined;
    }
  });

  fetched.forEach((node, i) => {
    if (shaped[i] === undefined) {
      // `nodeError.has` guard: a node already carrying a specific reason (an
      // output ceiling, say) must keep it — this generic fallback is for nodes
      // that produced nothing with nothing else recorded about why.
      if (!reshapeDrift.some((d) => d.nodeId === node.id) && !nodeError.has(node.id))
        nodeError.set(node.id, "reshape produced no output");
      return;
    }
    const parsed = CanonicalDataShapeSchema.safeParse(shaped[i]);
    if (parsed.success) {
      results.push({
        nodeId: node.id,
        handle: node.outputHandle,
        status: "SUCCESS",
        data: parsed.data,
      });
    } else {
      reshapeDrift.push({
        nodeId: node.id,
        tool: node.tool,
        oldScript: node.reshape.script ?? "",
        rawSample: raw.get(node.id),
        error: JSON.stringify(parsed.error.issues).slice(0, 800),
      });
    }
  });

  for (const node of input.nodes) {
    if (results.some((r) => r.nodeId === node.id)) continue;
    if (reshapeDrift.some((d) => d.nodeId === node.id)) continue;
    results.push({
      nodeId: node.id,
      handle: node.outputHandle,
      status: "ERROR",
      error: nodeError.get(node.id) ?? "data source unavailable",
    });
  }

  return { results, inputDrift, reshapeDrift };
}
