import type { CanonicalDataShape } from "@genui/shared";
import { TypedFailure } from "@loom/core";
import { fanout$ } from "@loom/orchestration";
import { mcpInvoke$ } from "@loom/plugin-mcp";
import { sandboxEval$ } from "@loom/plugin-sandbox";
import type { ExecutionContext } from "@loom/workflow-runtime";
import { describeEffectFailure, rethrowIfSuspension } from "../errors";
import type { ToolInfo } from "../wiring";
import { ensureScript } from "../wiring";
import { shapeFor } from "./catalogue";
import { type PrivateExecutionManifest, resolveParams, selectWaves } from "./manifest";
import type { PlanDiagnostic, PlanFailureKind } from "./outcome";
import { planToArtifacts } from "./publicLayout";
import { builtinReshape } from "./reshapers";
import { CanonicalDataShapeSchema, type ComposePlan } from "./validate";

// Shared generate/refine validation: execute every planned node once against
// the live MCP tools (sample calls, recorded), run its reshape script in the
// sandbox, and gate the result through the canonical-shape zod schema. The
// output doubles as the dashboard's first data payload.

export interface PlanValidationResult {
  artifacts: ReturnType<typeof planToArtifacts>;
  /** handle → canonical shape from the validation pass (free first hydration). */
  data: Record<string, CanonicalDataShape>;
  /** Human-readable failures, fed back to the LLM on the retry attempt. */
  failures: string[];
  /**
   * The SAME failures, classified. Kept parallel to `failures` rather than
   * replacing it: those strings are a prompt — they are appended to the retry
   * request and the model reads them — so their wording answers to what helps a
   * model correct itself, which is a different job from being countable.
   * One entry per string, in the same order.
   */
  diagnostics: PlanDiagnostic[];
}

export async function validatePlan(
  ctx: ExecutionContext,
  plan: ComposePlan,
  tools: ToolInfo[],
  blueprintId: string,
  title: string,
  userId: string,
  nowIso: string,
  attemptTag: string,
  /**
   * Component ids whose dataPlan is unchanged from the current checkpoint
   * (refine only). Validation failures there are PRE-EXISTING breakage —
   * e.g. backend drift the hydrate-time repair loop will heal — and must not
   * block the user's unrelated change.
   */
  preexisting: Set<string> = new Set()
): Promise<PlanValidationResult> {
  const failures: string[] = [];
  const diagnostics: PlanDiagnostic[] = [];
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  /**
   * Record a failure. `componentId` attributes it when there is one to blame —
   * that is what makes a rate answerable per widget type — but does NOT apply
   * the `preexisting` filter, because the static gate never did: a plan naming a
   * tool that no longer exists is broken for a refine too.
   */
  const fail = (kind: PlanFailureKind, message: string, componentId?: string): void => {
    failures.push(message);
    diagnostics.push({ kind, ...(componentId !== undefined && { componentId }) });
  };
  /** Record a component's failure, unless it is pre-existing breakage a refine
   * must not be blamed for (see `preexisting`). */
  const failComponent = (kind: PlanFailureKind, componentId: string, message: string): void => {
    if (preexisting.has(componentId)) return;
    failures.push(message);
    diagnostics.push({ kind, componentId });
  };

  // Cheap static gate first: unknown tools and unresolvable dependencies. Static
  // components (no dataPlan) carry inline content — nothing to validate here.
  const ids = new Set(plan.components.map((c) => c.id));
  // A dependency must name a DATA component. Depending on a static one passes
  // every other check — the id exists, the plan parses — but a static component
  // mints no manifest node, so at hydrate time the {{nodes.<id>.output.…}}
  // template resolves against nothing and the tool is called with a null where
  // an argument belonged. Nothing throws and nothing is logged; the widget just
  // shows wrong data. The two cases carry DIFFERENT messages because these
  // strings are fed back to the model on the retry pass, and "unknown component"
  // would send it hunting for a typo it did not make.
  const dataIds = new Set(plan.components.filter((c) => c.dataPlan !== undefined).map((c) => c.id));
  for (const c of plan.components) {
    if (c.dataPlan === undefined) continue;
    if (!toolByName.has(c.dataPlan.tool)) {
      fail("unknownTool", `component "${c.id}": tool "${c.dataPlan.tool}" does not exist`, c.id);
    }
    for (const dep of c.dataPlan.dependsOn) {
      if (ids.has(dep) && !dataIds.has(dep)) {
        fail(
          "dependsOnStatic",
          `component "${c.id}": dependsOn "${dep}", which is a static widget and produces no data`,
          c.id
        );
      } else if (!ids.has(dep))
        fail(
          "unknownDependency",
          `component "${c.id}": dependsOn unknown component "${dep}"`,
          c.id
        );
    }
  }
  const pins = new Map(tools.map((t) => [t.name, t.schemaHash]));
  const schemas = new Map(tools.map((t) => [t.name, t.inputSchema]));
  const artifacts = planToArtifacts(plan, blueprintId, title, pins, schemas);
  if (failures.length > 0) return { artifacts, data: {}, failures, diagnostics };

  const { manifest } = artifacts;
  const now = new Date(nowIso);
  const raw = new Map<string, unknown>();
  const waves = selectWaves(
    manifest,
    manifest.nodes.map((n) => n.outputHandle)
  );

  for (const [w, wave] of waves.entries()) {
    const inputs = wave.map((node) => ({
      toolName: node.tool,
      args: resolveParams(node, raw, userId, now),
      expectedSchemaHash: node.expectedSchemaHash,
    }));
    try {
      const outs = await fanout$(ctx, mcpInvoke$(`sample${attemptTag}#w${w}`), inputs, {
        limit: 4,
      });
      wave.forEach((node, i) => raw.set(node.id, outs[i]));
    } catch (err) {
      if (err instanceof TypedFailure) {
        fail("toolCallFailed", `tool call failed (${err.channel}): ${JSON.stringify(err.payload)}`);
        return { artifacts, data: {}, failures, diagnostics };
      }
      throw err;
    }
  }

  const nodes = manifest.nodes;
  // Script nodes run in the sandbox; built-in nodes reshape inline (no LLM, no
  // sandbox) — the common case, so most nodes never touch QuickJS.
  const scriptNodes = nodes.filter((n) => n.reshape.script);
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
      scriptShaped = await fanout$(ctx, sandboxEval$(`vshape${attemptTag}`), scriptInputs, {
        limit: 4,
      });
    } catch (err) {
      // Everything EXCEPT loom's suspension signal: a bare `catch` here would also
      // swallow the SuspendError `ctx.run` throws to park an in-doubt effect, and the
      // run would carry on with `undefined` instead of waiting to be resolved.
      rethrowIfSuspension(err);
      // The batch aborts on the FIRST failing script, losing the results of
      // siblings that DID succeed — so re-run each script in isolation. An
      // LLM-authored script can fail two ways: a TYPED outcome (limitExceeded /
      // shapeMismatch) OR an ordinary bug — a ReferenceError to an undefined
      // variable, a TypeError — which the sandbox surfaces as a plain, UNTYPED
      // Error by design (ADR 0064: an environment violation is not a domain
      // channel). Both must degrade to a single component failure (fed back to
      // the LLM on retry, dropped on the final attempt), never a crashed
      // /api/generate. The old `instanceof TypedFailure` guard re-threw the
      // untyped case and took the whole request down with it.
      scriptShaped = [];
      for (const [i, node] of scriptNodes.entries()) {
        try {
          scriptShaped[i] = await ctx.run(
            sandboxEval$(`vshape${attemptTag}#${i}`),
            scriptInputs[i]
          );
        } catch (evalErr) {
          rethrowIfSuspension(evalErr);
          scriptShaped[i] = undefined;
          failComponent(
            "reshapeCrashed",
            node.componentId,
            `component "${node.componentId}": reshape script crashed: ${describeEffectFailure(evalErr)}`
          );
        }
      }
    }
    scriptNodes.forEach((n, i) => scriptShapedById.set(n.id, scriptShaped[i]));
  }
  const shaped: unknown[] = nodes.map((node) => {
    if (node.reshape.script) return scriptShapedById.get(node.id);
    const built = builtinReshape(node.tool, node.componentType, raw.get(node.id));
    if (built === undefined) {
      failComponent(
        "noBuiltinReshaper",
        node.componentId,
        `component "${node.componentId}": no built-in reshaper for ${node.tool} → ${node.componentType}; provide a reshapeScript`
      );
    }
    return built;
  });

  const componentById = new Map(plan.components.map((c) => [c.id, c]));
  const data: Record<string, CanonicalDataShape> = {};
  nodes.forEach((node, i) => {
    if (shaped[i] === undefined) return; // crash already recorded above
    const parsed = CanonicalDataShapeSchema.safeParse(shaped[i]);
    const component = componentById.get(node.componentId);
    if (!parsed.success) {
      failComponent(
        "invalidCanonicalShape",
        node.componentId,
        `component "${node.componentId}": reshape output is not a valid canonical shape: ${JSON.stringify(parsed.error.issues).slice(0, 500)}; raw tool output sample: ${JSON.stringify(raw.get(node.id)).slice(0, 500)}`
      );
      return;
    }
    const expected = component ? shapeFor(userId, component.type) : undefined;
    if (expected !== undefined && parsed.data.type !== expected) {
      failComponent(
        "wrongShapeForWidget",
        node.componentId,
        `component "${node.componentId}": widget type ${component?.type} needs shape "${expected}" but the script returned "${parsed.data.type}"`
      );
      return;
    }
    data[node.outputHandle] = parsed.data;
  });

  return { artifacts, data, failures, diagnostics };
}

export type { PrivateExecutionManifest };
