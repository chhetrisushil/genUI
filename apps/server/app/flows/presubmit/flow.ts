import type { CheckResult, RegistrySnapshot, Verdict } from "@genui/shared";
import { verdictOf } from "@genui/shared";
import { runExperienceChecks } from "@genui/shared/governance";
import { flow$ } from "@loomwork/core";
import type { Experience } from "@loomwork/ui-core";
import type { FlowRunner, RegisteredFlow } from "@loomwork/workflow-runtime";
import { z } from "zod";
import { authoringCatalogFor } from "../../authoring/catalog";
import { DEPLOYED_RENDERER_KINDS } from "../../experience/deployedKinds";

// ── presubmit ────────────────────────────────────────────────────────────────
// The automated gate: a flow that runs the check set over an Experience and joins their typed
// results into a structured report (design §7). The checks are pure functions of (experience,
// registry snapshot, renderer coverage), IO already resolved by the caller (slice 6.2 / A4b: they
// read `Experience`, A4a's `runExperienceChecks`; the vocabulary floor became renderer coverage,
// U7). The flow is deterministic and replayable, so every presubmit is an auditable run and the
// report is reproducible from its inputs. The coverage's catalogue is the OWNER's authoring
// catalogue and its kinds the deployed client's — both re-derived here, so the recorded input stays
// plain data.

export interface PresubmitInput {
  experience: Experience;
  registry: RegistrySnapshot;
  /** Whose components the catalogue includes (the lineage owner). */
  ownerId: string;
}

export interface PresubmitOutput {
  checks: CheckResult[];
  verdict: Verdict;
}

const runner: FlowRunner<PresubmitInput, PresubmitOutput> = async (_ctx, input) => {
  const checks = runExperienceChecks(input.experience, input.registry, {
    catalog: authoringCatalogFor(input.ownerId),
    surface: "web",
    kinds: DEPLOYED_RENDERER_KINDS,
  });
  return { checks, verdict: verdictOf(checks) };
};

export const PresubmitFlow: RegisteredFlow = {
  definition: flow$({
    id: "presubmit",
    name: "Presubmit gate — machine checks over an Experience",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<PresubmitInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<PresubmitOutput>,
    steps: [],
    effectClass: "pure",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
