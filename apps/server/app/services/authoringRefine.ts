import type { LoomApp } from "@loomwork/app";
import { authorOpRefusal } from "../authoring/ops";
import { RefineBlueprintFlow, type RefineBpFlowOutput } from "../flows/refine-blueprint/flow";
import { newId } from "../store/db";
import { type RefineResult, landRefinement, loadHead } from "./authoringBlueprints";

// ── Conversational refinement of an authoring blueprint (design §3.4) ────────
// The durable `refine-blueprint` flow (model call + deterministic materialiser over loom-ui ops,
// salted by the author) runs against the CURRENT head; its materialised ops are landed as ONE
// `prompt` operation by `landRefinement`, on the head the flow read (`expectedHead`): a concurrent
// edit between the model call and the landing is a 409, never a silent rebase of stale ops.
// Scrub replays the primitives with zero model calls.

let app: LoomApp | undefined;
export function bindRefineApp(a: LoomApp): void {
  app = a;
}

export async function refineBlueprint(input: {
  blueprintId: string;
  instruction: string;
  /** The authenticated principal. */
  author: string;
}): Promise<RefineResult> {
  if (app === undefined) throw new Error("authoring refine is not bound to the loom app");
  const { head } = await loadHead(input.blueprintId);
  const handle = await app.runtime.start(
    RefineBlueprintFlow as Parameters<LoomApp["runtime"]["start"]>[0],
    { experience: head, instruction: input.instruction, author: input.author },
    { executionId: `refine-${newId("exec")}` }
  );
  const state = await handle.waitForCompletion();
  const out = state.variables._output as RefineBpFlowOutput | undefined;
  if (!out || !out.ok || !out.materialized)
    return { ok: false, error: out?.error ?? "refinement failed" };
  // The materialiser only mints author ops; held to the list anyway, so the one place that lands
  // ops from a model can never widen what an author may do.
  for (const op of out.materialized) {
    const refusal = authorOpRefusal(op);
    if (refusal !== undefined) return { ok: false, error: refusal.message };
  }
  return landRefinement({
    blueprintId: input.blueprintId,
    instruction: input.instruction,
    materialized: out.materialized,
    ...(out.summary !== undefined && { summary: out.summary }),
    author: input.author,
    expectedHead: head.versionHash,
  });
}
