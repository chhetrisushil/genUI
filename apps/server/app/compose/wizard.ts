import type { FormSpec } from "@genui/shared";
import type { WorkflowSpec, WorkflowStep } from "./workflow";

// ── Wizard — a sequence of human form-gate steps (declarative spine) ──────────
// A wizard is expressed as an ordinary WorkflowSpec: an ordered chain of "gate"
// steps, each carrying a FormSpec. The durable runtime parks on each gate in
// turn; every submission resumes the run to the next gate. When the last gate is
// answered the workflow completes, and the caller reads each gate's collected
// values (the merged form outputs) to drive a culminating action — here,
// generating a dashboard from the assembled answers.
//
// This reuses the exact gate primitive that powers "ask the analyst"
// (ctx.suspend + respondToGate); a wizard is just a longer, self-contained chain
// of them. Chaining the gates with dependsOn makes their order explicit and
// deterministic in the task DAG.

/** One step of a wizard: a titled/questioned form the user fills in. */
export interface WizardStep {
  /** Unique step id — the gate's durable correlation key and template namespace. */
  id: string;
  title?: string;
  /** Prompt text shown above the form. */
  question?: string;
  form: FormSpec;
}

/** Build the WorkflowSpec for a wizard from its ordered steps. Each step becomes
 * a clarification gate that carries its form + progress metadata (so the caller
 * can surface "step i of N"); consecutive gates are chained via dependsOn. */
export function wizardSpec(goal: string, steps: WizardStep[]): WorkflowSpec {
  const gateSteps: WorkflowStep[] = steps.map((s, i) => ({
    id: s.id,
    kind: "gate",
    ref: undefined,
    inputs: {
      kind: "clarification",
      ...(s.question !== undefined && { question: s.question }),
      ...(s.title !== undefined && { title: s.title }),
      form: s.form,
      // Progress metadata the caller surfaces to the client.
      step: i + 1,
      totalSteps: steps.length,
    },
    dependsOn: i === 0 ? [] : [steps[i - 1].id],
  }));
  return { goal, steps: gateSteps };
}

/** Merge every gate step's submitted values (a completed wizard run's outputs)
 * into one flat map. Wizard field names are unique across steps, so a flat merge
 * preserves them all for the culminating template. */
export function collectWizardValues(
  steps: { id: string; status: "SUCCESS" | "ERROR"; output?: unknown }[]
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const s of steps) {
    if (s.status === "SUCCESS" && s.output !== null && typeof s.output === "object") {
      Object.assign(values, s.output as Record<string, unknown>);
    }
  }
  return values;
}
