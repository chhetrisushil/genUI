import type { CanonicalDataShape } from "@genui/shared";
import { TypedFailure, flow$ } from "@loom/core";
import { fanout$ } from "@loom/orchestration";
import { mcpInvoke$ } from "@loom/plugin-mcp";
import { sandboxEval$ } from "@loom/plugin-sandbox";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import {
  type ManifestNode,
  resolveParams,
  selectWaves,
} from "../../compose/manifest";
import { CanonicalDataShapeSchema } from "../../compose/validate";
import { ensureScript } from "../../wiring";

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
  reshapeDrift: { nodeId: string; tool: string; oldScript: string; rawSample: unknown; error: string }[];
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
      if (!(err instanceof TypedFailure)) throw err;
      // Re-walk the wave serially: recorded frames substitute for free; the
      // failed node re-runs — drifted pins under a re-minted #repair identity.
      for (const [i, node] of wave.entries()) {
        try {
          const out = await ctx.run(mcpInvoke$(`fetch#w${w}#${i}`), invokeInputs[i]);
          raw.set(node.id, out);
        } catch (nodeErr) {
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
          } else if (nodeErr instanceof TypedFailure) {
            nodeError.set(node.id, `${nodeErr.channel}: ${JSON.stringify(nodeErr.payload)}`);
          } else {
            nodeError.set(node.id, String(nodeErr));
          }
        }
      }
    }
  }

  // Reshape everything that fetched, then gate through the canonical schema.
  const fetched = input.nodes.filter((n) => raw.has(n.id));
  const evalInputs = await Promise.all(
    fetched.map(async (node) => ({
      scriptRef: await ensureScript(node.reshape.script),
      input: raw.get(node.id),
    }))
  );

  const results: NodeResult[] = [];
  const reshapeDrift: HydrateOutput["reshapeDrift"] = [];
  let shaped: unknown[] = [];
  try {
    shaped = await fanout$(ctx, sandboxEval$("reshape"), evalInputs, { limit: 4 });
  } catch (err) {
    if (!(err instanceof TypedFailure)) throw err;
    // A script crashed — evaluate serially so healthy nodes still hydrate.
    shaped = [];
    for (const [i, node] of fetched.entries()) {
      try {
        shaped[i] = await ctx.run(sandboxEval$(`reshape#${i}`), evalInputs[i]);
      } catch (evalErr) {
        shaped[i] = undefined;
        reshapeDrift.push({
          nodeId: node.id,
          tool: node.tool,
          oldScript: node.reshape.script,
          rawSample: raw.get(node.id),
          error: evalErr instanceof TypedFailure ? `${evalErr.channel}: ${JSON.stringify(evalErr.payload)}` : String(evalErr),
        });
      }
    }
  }

  fetched.forEach((node, i) => {
    if (shaped[i] === undefined) {
      if (!reshapeDrift.some((d) => d.nodeId === node.id)) {
        nodeError.set(node.id, "reshape produced no output");
      }
      return;
    }
    const parsed = CanonicalDataShapeSchema.safeParse(shaped[i]);
    if (parsed.success) {
      results.push({ nodeId: node.id, handle: node.outputHandle, status: "SUCCESS", data: parsed.data });
    } else {
      reshapeDrift.push({
        nodeId: node.id,
        tool: node.tool,
        oldScript: node.reshape.script,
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
    steps: [],
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
