import { SuspendError, TypedFailure, flow$ } from "@loomwork/core";
import { CHILD_FAILED, awaitChild } from "@loomwork/orchestration";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { mcpInvoke$ } from "@loomwork/plugin-mcp";
import type { ExecutionContext, FlowRunner, RegisteredFlow } from "@loomwork/workflow-runtime";
import { z } from "zod";
import { AGENT_EFFECT_IDS } from "../../agents/ids";
import { runAgentLoop } from "../../agents/loop";
import { delegatedGrantsFor } from "../../capabilities/grants";
import { capabilityFlowId } from "../../capabilities/registry";
import {
  type WorkflowSpec,
  WorkflowSpecSchema,
  type WorkflowStep,
  resolveStepInputs,
} from "../../compose/workflow";
import { topoWaves } from "../../dag/executor";
import { GATE_SIGNAL } from "../../human/effects";
import { classifyRefusal } from "../../refusal";
import { reaches$, reachesAll$ } from "../declare";

// ── run-workflow — the task-DAG interpreter (declarative spine) ──────────────
// Walks a WorkflowSpec in dependency waves and executes each step by kind:
//   • capability → awaitChild spawns the capability's flow as a durable child
//     and resumes this parent with its output (the recommended loom pattern for
//     one flow invoking another);
//   • tool → a recorded mcpInvoke$ effect.
// Agent + gate steps arrive in later phases; today they fail typed so a spec that
// uses them is rejected loudly rather than silently skipped.
//
// This is the OUTER orchestration. It never hydrates widgets — a capability step
// (e.g. build-dashboard) produces the layout + plan manifest, and the
// LLM-free reload path (serveDashboard over the Experience) is untouched.

export interface RunWorkflowInput {
  spec: WorkflowSpec;
  /** Shared context merged into every capability step's input (userId, nowIso, tools…). */
  context: Record<string, unknown>;
}

export interface StepResult {
  id: string;
  kind: WorkflowStep["kind"];
  ref: string | undefined;
  status: "SUCCESS" | "ERROR";
  output?: unknown;
  error?: string;
}

export interface RunWorkflowOutput {
  ok: boolean;
  steps: StepResult[];
  error?: string;
}

/**
 * Identity keys a step's (spec-authored, template-resolved) inputs may never set: the caller's identity
 * comes only from the server-built `context`. A capability child or a domain tool trusts these fields for
 * RBAC, so a step input must not be able to impersonate anyone. Every spec is server-authored, so an
 * identity key in a step's inputs is a programming error: refuse it loudly rather than drop it (a silent
 * drop hides a caller that put the identity in the wrong place and runs it as nobody).
 */
const IDENTITY_KEYS = ["userId", "__user"] as const;
function refuseIdentity(
  step: WorkflowStep,
  inputs: Record<string, unknown>
): Record<string, unknown> {
  for (const k of IDENTITY_KEYS)
    if (Object.hasOwn(inputs, k))
      throw new TypeError(
        `step "${step.id}": inputs may not set "${k}"; pass the caller's identity as context.userId`
      );
  return inputs;
}

/**
 * A capability child's input is the shared context plus the step's inputs. The context is the caller's
 * (server-built) word on `dashboardId`, `nowIso`, `tools` and the like, so a step input that names the
 * same key is refused rather than silently overriding it (or being overridden by it).
 */
function capabilityInput(
  step: WorkflowStep,
  inputs: Record<string, unknown>,
  context: Record<string, unknown>
): Record<string, unknown> {
  refuseIdentity(step, inputs);
  for (const k of Object.keys(inputs))
    if (Object.hasOwn(context, k))
      throw new TypeError(`step "${step.id}": input "${k}" collides with the caller's context`);
  return { ...context, ...inputs };
}

async function runStep(
  ctx: ExecutionContext,
  step: WorkflowStep,
  inputs: Record<string, unknown>,
  context: Record<string, unknown>
): Promise<unknown> {
  switch (step.kind) {
    case "capability": {
      if (step.ref === undefined) throw new Error(`capability step "${step.id}" requires a ref`);
      const flowId = capabilityFlowId(step.ref);
      if (flowId === undefined) throw new Error(`unknown capability "${step.ref}"`);
      // Capability input = shared context + the step's (template-resolved) inputs.
      //
      // K12.4 — confer only the child's OWN authority. run-workflow holds
      // agent.run + mcp.invoke; a `remap-component` child receives neither, so the
      // spine's authority does not leak into everything it spawns. The supervisor
      // signs this subset into a token bound to the child's execution id, and the
      // authorizer admits an effect only in the intersection of the token and the
      // child's own row — so a widened token still cannot escalate.
      const grants = delegatedGrantsFor(flowId);
      return awaitChild(ctx, {
        key: step.id,
        flowId,
        // Identity and the other context keys come only from `context` (see capabilityInput).
        input: capabilityInput(step, inputs, context),
        ...(grants !== undefined && { grants }),
      });
    }
    case "tool": {
      if (step.ref === undefined) throw new Error(`tool step "${step.id}" requires a ref`);
      // The domain tools' RBAC reads `__user`: set it from the caller's context (as the agent leaf
      // does), never from the step's inputs. With no caller there is no one to run as: refuse (as
      // the agent leaf does) rather than send a call RBAC would quietly answer with nothing.
      const user = context.userId;
      if (typeof user !== "string" || user === "")
        throw new TypeError(`tool step "${step.id}" needs the caller's identity (context.userId)`);
      return ctx.run(mcpInvoke$(`tool:${step.id}`), {
        toolName: step.ref,
        args: { ...refuseIdentity(step, inputs), __user: user },
      });
    }
    case "agent": {
      // ReAct leaf: a bounded agent turn with live tool-calling. The task/goal is
      // the step's inputs.prompt (template-resolvable from prior outputs).
      //
      // ADR 0087 — run the loop HERE, in the runner body, rather than inside one
      // `agent.run` effect. A handler holds only `emit`, so the whole loop was a
      // single frame: a crash on the last turn re-ran every earlier model call and
      // every tool call already paid for. `agentLoop$` issues `ctx.execute` per
      // turn, so a re-drive serves completed turns from the log.
      if (step.ref === undefined) throw new Error(`agent step "${step.id}" requires a ref`);
      const prompt = typeof inputs.prompt === "string" ? inputs.prompt : undefined;
      if (prompt === undefined)
        throw new Error(`agent step "${step.id}" requires an inputs.prompt`);
      return runAgentLoop(ctx, { agentId: step.ref, prompt, context });
    }
    case "gate":
      // Human-in-the-loop: park the workflow durably (ctx.suspend) until a resume
      // delivers the response, which ctx.suspend returns → becomes this step's
      // output (readable by downstream steps via templating). The gate's
      // question/kind/choices live in the spec, which the caller surfaces to the
      // client; the suspension only needs the correlation key (the step id).
      return ctx.suspend({ on: GATE_SIGNAL, correlationKey: step.id });
    default:
      throw new Error(`unknown step kind "${(step as WorkflowStep).kind}"`);
  }
}

/**
 * What a failed step says, and what it must not say.
 *
 * A failed capability child reaches the parent as a `childFailed` TypedFailure whose own message is
 * just `typed failure on channel "childFailed"`; the child's reason (`String(error)`, i.e.
 * `"<ClassName>: <message>"`) rides in the payload. That reason can be a Postgres error, an
 * authorisation denial naming internal ids, a model's raw text. It must never become end-user text.
 *
 * So only a RECOGNISED control-plane refusal (budget, rate limit, kill switch, spawn limit;
 * `classifyRefusal` matches the class name) is forwarded, with its class name so that
 * `describeRefusal` can turn it into a plain sentence at the HTTP boundary. Anything else is replaced
 * by the generic wording and its detail goes to the server log. A refusal caught in-process (an agent
 * step) has no class name in its `message`, so the name is prefixed.
 */
function describeStepError(err: unknown, stepId: string): string {
  if (err instanceof TypedFailure && err.channel === CHILD_FAILED) {
    const reason = (err.payload as { error?: unknown } | null)?.error;
    if (typeof reason === "string" && classifyRefusal(reason) !== undefined) {
      return `child failed: ${reason}`;
    }
    console.error(
      `[genui] run-workflow step "${stepId}": capability child failed: ${String(reason).slice(0, 500)}`
    );
    return err.message;
  }
  // `err.name` itself must be a refusal class: a plain Error whose MESSAGE says "QuotaExceededError: ..."
  // is not one.
  if (err instanceof Error && classifyRefusal(`${err.name}: x`) !== undefined) {
    return `${err.name}: ${err.message}`;
  }
  const plain = err instanceof Error ? err.message : String(err);
  // A message that merely BEGINS like a refusal ("QuotaExceededError: ...") must not be read as one
  // once the step id is prefixed to it: mark it as ordinary text.
  return classifyRefusal(plain) !== undefined ? `failed: ${plain}` : plain;
}

const runner: FlowRunner<RunWorkflowInput, RunWorkflowOutput> = async (ctx, input) => {
  const spec = WorkflowSpecSchema.parse(input.spec);
  const waves = topoWaves(spec.steps);
  const outputs = new Map<string, unknown>();
  const results: StepResult[] = [];
  const errors: string[] = [];

  for (const wave of waves) {
    // Capability steps use awaitChild (one suspend/resume cycle each), so steps
    // run SEQUENTIALLY within a wave for Phase 1. Parallel fan-out of independent
    // steps is a follow-up (needs fanout$ over sub-flows).
    for (const step of wave) {
      const missingDep = step.dependsOn.find((d) => !outputs.has(d));
      if (missingDep !== undefined) {
        const error = `dependency "${missingDep}" produced no output`;
        results.push({ id: step.id, kind: step.kind, ref: step.ref, status: "ERROR", error });
        errors.push(`${step.id}: ${error}`);
        continue;
      }
      const inputs = resolveStepInputs(step.inputs, outputs);
      try {
        const output = await runStep(ctx, step, inputs, input.context);
        outputs.set(step.id, output);
        results.push({ id: step.id, kind: step.kind, ref: step.ref, status: "SUCCESS", output });
      } catch (err) {
        // A capability step's awaitChild parks the parent by THROWING SuspendError
        // (a control-flow signal, not a failure) — it must propagate so the runtime
        // suspends and the supervisor can resume us with the child's output. Only
        // genuine step failures become an ERROR result.
        if (err instanceof SuspendError) throw err;
        const error = describeStepError(err, step.id);
        results.push({ id: step.id, kind: step.kind, ref: step.ref, status: "ERROR", error });
        errors.push(`${step.id}: ${error}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    steps: results,
    ...(errors.length > 0 && { error: errors.join("; ") }),
  };
};

export const RunWorkflowFlow: RegisteredFlow = {
  definition: flow$({
    id: "run-workflow",
    name: "Run a workflow spec (task DAG)",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<RunWorkflowInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<RunWorkflowOutput>,
    // NO `resumeSchemas` here, deliberately — do not add one (ADR 0077).
    //
    // This flow's gate payload is the answers to a FORM whose fields come from the
    // workflow spec at runtime (FormField.name, authored per dashboard), so its keys
    // cannot be enumerated statically. A `z.object({…})` would strip every one of
    // them — and because the parsed value is BOTH what is appended and what
    // ctx.suspend returns, the erasure would not stop at the log: downstream steps
    // reading {{steps.<gateId>.output.<field>}} would template against undefined, and
    // replay would reproduce that forever. `z.record` would keep the keys but assert
    // only "is an object".
    //
    // There is nothing to gain either way: respondToGate already re-derives the
    // PARKED gate's own FormSpec from durable state and runs validateForm against it
    // before resuming (services/dashboards.ts). That is a per-gate, dynamic contract —
    // strictly stronger than any static schema could express here.
    // The spine reaches mcp.invoke for "tool" steps, and the whole agent menu —
    // model plus every tool — because ADR 0087's loop dispatches them from THIS
    // runner. Capability children are NOT here: they run as their own executions
    // under their own workflowId, with only the subset awaitChild confers.
    steps: [reaches$(MCP_INVOKE_TOOL_ID), ...reachesAll$(AGENT_EFFECT_IDS)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
