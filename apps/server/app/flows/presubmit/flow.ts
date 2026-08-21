import {
  type Blueprint,
  type CheckResult,
  type ClientFloor,
  type RegistrySnapshot,
  type Verdict,
  checkBindingCompleteness,
  checkCostLatency,
  checkLocalization,
  checkPinFreshness,
  checkRbacFeasibility,
  checkSchemaDag,
  checkSensitiveExposure,
  checkVocabularyFloor,
  verdictOf,
} from "@genui/shared";
import { flow$ } from "@loom/core";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";

// ── presubmit ────────────────────────────────────────────────────────────────
// The automated gate: a flow that fans the check set out and joins their typed
// results into a structured report (design §7). DE-1's `all$` durable combinator
// is not in this loom build, so the checks — pure functions of (blueprint,
// registry snapshot, client floor), IO already resolved by the caller — fan out
// via Promise.all here; each still produces a typed CheckResult rather than a
// stack trace. The flow is deterministic and replayable, so every presubmit is
// an auditable run and the report is reproducible from its inputs.

export interface PresubmitInput {
  blueprint: Blueprint;
  registry: RegistrySnapshot;
  floor: ClientFloor;
}

export interface PresubmitOutput {
  checks: CheckResult[];
  verdict: Verdict;
}

const runner: FlowRunner<PresubmitInput, PresubmitOutput> = async (_ctx, input) => {
  const { blueprint: bp, registry, floor } = input;
  const checks = await Promise.all([
    Promise.resolve().then(() => checkSchemaDag(bp)),
    Promise.resolve().then(() => checkBindingCompleteness(bp)),
    Promise.resolve().then(() => checkPinFreshness(bp, registry)),
    Promise.resolve().then(() => checkRbacFeasibility(bp, registry)),
    Promise.resolve().then(() => checkVocabularyFloor(bp, floor)),
    Promise.resolve().then(() => checkCostLatency(bp)),
    Promise.resolve().then(() => checkSensitiveExposure(bp)),
    Promise.resolve().then(() => checkLocalization(bp)),
  ]);
  return { checks, verdict: verdictOf(checks) };
};

export const PresubmitFlow: RegisteredFlow = {
  definition: flow$({
    id: "presubmit",
    name: "Presubmit gate — fan-out of machine checks",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<PresubmitInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<PresubmitOutput>,
    steps: [],
    effectClass: "pure",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
