import { flow$, handler$, step$ } from "@loom/core";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import { type ScanSummary, scanTools } from "../../domain/toolWatch";

// One occurrence of the MCP tool-watch schedule (cron "* * * * *"): a single
// recorded step running the poll+hash diff. Deterministic executionIds
// (`tool-watch@<occurrence>`) make firing idempotent across restarts.

const ScanStep = step$({
  id: "scan-tools",
  name: "Scan MCP tools for changes",
  inputSchema: z.object({}),
  outputSchema: z.object({
    discovered: z.array(z.string()),
    changed: z.array(z.string()),
    removed: z.array(z.string()),
  }),
  handler: handler$(async () => scanTools()),
});

const runner: FlowRunner<Record<string, never>, ScanSummary> = (ctx) =>
  ctx.run(ScanStep, {}) as Promise<ScanSummary>;

export const ToolWatchFlow: RegisteredFlow = {
  definition: flow$({
    id: "tool-watch",
    name: "MCP tool change detection",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({}).passthrough(),
    steps: [ScanStep],
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
