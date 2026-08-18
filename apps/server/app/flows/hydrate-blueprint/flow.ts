import type { CanonicalDataShape } from "@genui/shared";
import { TypedFailure, flow$ } from "@loom/core";
import { fanout$ } from "@loom/orchestration";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { mcpInvoke$ } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import { sandboxEval$ } from "@loom/plugin-sandbox";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import { type ManifestNode, resolveParams, selectWaves } from "../../compose/manifest";
import { builtinReshape } from "../../compose/reshapers";
import { CanonicalDataShapeSchema } from "../../compose/validate";
import { describeEffectFailure, rethrowIfSuspension } from "../../errors";
import { OUTPUT_CEILING_MESSAGE, ensureScript, isOutputCeiling } from "../../wiring";
import { reaches$, reachesAll$ } from "../declare";

// ── hydrate-blueprint — the LLM-free interpreter (vision §2.1, §8) ───────────
// Walks the PrivateExecutionManifest DAG: topo waves → mcpInvoke$ per node
// (input-schema pins verified per call, viewer's userId injected as __user) →
// sandboxEval$ reshape → canonical-shape zod gate. The LLM never runs here.
//
// Drift handling:
//  - INPUT-schema drift (typed schemaDrift): re-run that node accepting the
//    observed hash (args unchanged — a benign pin move) and report it so the
//    route can persist a repair checkpoint + notification.
//  - OUTPUT drift (reshape emits an invalid canonical shape): reported as a
//    reshapeDrift candidate with the live raw sample; the route awakens the
//    repair-manifest flow (the only place an LLM re-enters).

export interface HydrateInput {
  userId: string;
  nowIso: string;
  nodes: ManifestNode[];
  /** Control-panel filter overrides (param name → value), applied to declaring nodes. */
  paramOverrides?: Record<string, unknown>;
  /** Widget-scoped overrides (componentId → param name → value), layered over
   * `paramOverrides` for that one node. */
  componentParamOverrides?: Record<string, Record<string, unknown>>;
}

export interface NodeResult {
  nodeId: string;
  handle: string;
  status: "SUCCESS" | "ERROR";
  data?: CanonicalDataShape;
  error?: string;
}

export interface HydrateOutput {
  results: NodeResult[];
  inputDrift: { nodeId: string; tool: string; expectedSchemaHash: string; observedHash: string }[];
  reshapeDrift: {
    nodeId: string;
    tool: string;
    oldScript: string;
    rawSample: unknown;
    error: string;
  }[];
}

const runner: FlowRunner<HydrateInput, HydrateOutput> = async (ctx, input) => {
  const now = new Date(input.nowIso);
  const manifest = { nodes: input.nodes };
  const waves = selectWaves(
    manifest,
    input.nodes.map((n) => n.outputHandle)
  );

  const raw = new Map<string, unknown>();
  const nodeError = new Map<string, string>();
  const inputDrift: HydrateOutput["inputDrift"] = [];

  for (const [w, wave] of waves.entries()) {
    const invokeInputs = wave.map((node) => ({
      toolName: node.tool,
      args: resolveParams(node, raw, input.userId, now),
      expectedSchemaHash: node.expectedSchemaHash,
    }));
    try {
      const outs = await fanout$(ctx, mcpInvoke$(`fetch#w${w}`), invokeInputs, { limit: 4 });
      wave.forEach((node, i) => raw.set(node.id, outs[i]));
    } catch (err) {
      // Same reasoning as the reshape batch below: one node's tool failing — typed
      // or not — must cost that node, not the execution. A transport-level throw
      // from a single backend used to abort every wave.
      rethrowIfSuspension(err);
      // Re-walk the wave serially: recorded frames substitute for free; the
      // failed node re-runs — drifted pins under a re-minted #repair identity.
      for (const [i, node] of wave.entries()) {
        try {
          const out = await ctx.run(mcpInvoke$(`fetch#w${w}#${i}`), invokeInputs[i]);
          raw.set(node.id, out);
        } catch (nodeErr) {
          rethrowIfSuspension(nodeErr);
          if (nodeErr instanceof TypedFailure && nodeErr.channel === "schemaDrift") {
            const payload = nodeErr.payload as { observedHash: string };
            inputDrift.push({
              nodeId: node.id,
              tool: node.tool,
              expectedSchemaHash: node.expectedSchemaHash,
              observedHash: payload.observedHash,
            });
            const out = await ctx.run(mcpInvoke$(`fetch#w${w}#${i}#repair`), {
              ...invokeInputs[i],
              expectedSchemaHash: payload.observedHash,
            });
            raw.set(node.id, out);
          } else {
            nodeError.set(node.id, describeEffectFailure(nodeErr));
          }
        }
      }
    }
  }

  // Reshape everything that fetched, then gate through the canonical schema.
  // Script nodes run in the sandbox; built-in nodes reshape inline (no sandbox).
  const fetched = input.nodes.filter((n) => raw.has(n.id));
  const results: NodeResult[] = [];
  const reshapeDrift: HydrateOutput["reshapeDrift"] = [];

  const scriptNodes = fetched.filter((n) => n.reshape.script);
  const scriptInputs = await Promise.all(
    scriptNodes.map(async (node) => ({
      scriptRef: await ensureScript(node.reshape.script as string),
      input: raw.get(node.id),
    }))
  );
  const scriptShapedById = new Map<string, unknown>();
  if (scriptNodes.length > 0) {
    let scriptShaped: unknown[] = [];
    try {
      scriptShaped = await fanout$(ctx, sandboxEval$("reshape"), scriptInputs, { limit: 4 });
    } catch (err) {
      // A reshape script is LLM-authored, so it fails two ways: a typed outcome
      // (limitExceeded / shapeMismatch) or an ordinary bug — a ReferenceError to an
      // undefined variable, a TypeError — which the sandbox surfaces as a plain,
      // UNTYPED Error by design (ADR 0064: an environment violation is not a domain
      // channel). Both are ONE widget's problem. The old `instanceof TypedFailure`
      // guard re-threw the untyped case and failed the whole durable execution, so a
      // single bad script took every other widget's data down with it — and, being
      // durable, replay reproduced it. compose/validatePlan.ts had already fixed this
      // exact class on its own path; this one was missed.
      rethrowIfSuspension(err);
      scriptShaped = [];
      for (const [i, node] of scriptNodes.entries()) {
        try {
          scriptShaped[i] = await ctx.run(sandboxEval$(`reshape#${i}`), scriptInputs[i]);
        } catch (evalErr) {
          rethrowIfSuspension(evalErr);
          scriptShaped[i] = undefined;
          // An output overrun is a ceiling, not drift: repairing it would re-author
          // the same correct script every open. Report it instead.
          if (isOutputCeiling(evalErr)) {
            nodeError.set(node.id, OUTPUT_CEILING_MESSAGE);
            continue;
          }
          reshapeDrift.push({
            nodeId: node.id,
            tool: node.tool,
            oldScript: node.reshape.script ?? "",
            rawSample: raw.get(node.id),
            error: describeEffectFailure(evalErr),
          });
        }
      }
    }
    scriptNodes.forEach((n, i) => scriptShapedById.set(n.id, scriptShaped[i]));
  }

  const shaped: unknown[] = fetched.map((node) => {
    if (node.reshape.script) return scriptShapedById.get(node.id);
    try {
      const built = builtinReshape(node.tool, node.componentType, raw.get(node.id));
      if (built === undefined)
        throw new Error(`no built-in reshaper for ${node.tool} → ${node.componentType}`);
      return built;
    } catch (e) {
      // A built-in mapping that no longer fits the raw shape → drift-repair
      // writes a script (oldScript empty: repair authors one from scratch).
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
      if (!reshapeDrift.some((d) => d.nodeId === node.id) && !nodeError.has(node.id)) {
        nodeError.set(node.id, "reshape produced no output");
      }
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
};

export const HydrateBlueprintFlow: RegisteredFlow = {
  definition: flow$({
    id: "hydrate-blueprint",
    name: "Hydrate blueprint (LLM-free)",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<HydrateInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<HydrateOutput>,
    steps: [reaches$(MCP_INVOKE_TOOL_ID), reaches$(SANDBOX_TOOL_ID)],
    effectClass: "read",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
