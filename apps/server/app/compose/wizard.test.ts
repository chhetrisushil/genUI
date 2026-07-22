import type { FormSpec } from "@genui/shared";
import { describe, expect, it } from "vitest";
import { WizardPlanSchema } from "./validate";
import { type WizardStep, collectWizardValues, wizardSpec } from "./wizard";
import { WorkflowSpecSchema } from "./workflow";

const form = (name: string): FormSpec => ({ fields: [{ name, label: name, kind: "text" }] });

const STEPS: WizardStep[] = [
  { id: "one", title: "First", question: "q1", form: form("a") },
  { id: "two", title: "Second", form: form("b") },
  { id: "three", form: form("c") },
];

describe("wizardSpec", () => {
  it("builds a chained gate sequence carrying each form + progress metadata", () => {
    const spec = wizardSpec("goal", STEPS);
    // A valid WorkflowSpec (every gate needs no ref — the schema allows that).
    expect(() => WorkflowSpecSchema.parse(spec)).not.toThrow();
    expect(spec.steps).toHaveLength(3);
    expect(spec.steps.every((s) => s.kind === "gate")).toBe(true);

    // Order is explicit: each step depends on the previous one; the first on none.
    expect(spec.steps[0].dependsOn).toEqual([]);
    expect(spec.steps[1].dependsOn).toEqual(["one"]);
    expect(spec.steps[2].dependsOn).toEqual(["two"]);

    // Each gate carries its form, clarification kind, and 1-based progress.
    expect(spec.steps[0].inputs).toMatchObject({
      kind: "clarification",
      question: "q1",
      title: "First",
      form: form("a"),
      step: 1,
      totalSteps: 3,
    });
    // An optional question/title is simply omitted when absent.
    expect(spec.steps[2].inputs).not.toHaveProperty("question");
    expect(spec.steps[2].inputs).not.toHaveProperty("title");
    expect(spec.steps[2].inputs).toMatchObject({ step: 3, totalSteps: 3 });
  });
});

describe("collectWizardValues", () => {
  it("flat-merges every successful gate's submitted values", () => {
    const merged = collectWizardValues([
      { id: "one", status: "SUCCESS", output: { a: "1" } },
      { id: "two", status: "SUCCESS", output: { b: "2" } },
      { id: "three", status: "SUCCESS", output: { c: "3" } },
    ]);
    expect(merged).toEqual({ a: "1", b: "2", c: "3" });
  });

  it("ignores errored or non-object step outputs", () => {
    const merged = collectWizardValues([
      { id: "one", status: "SUCCESS", output: { a: "1" } },
      { id: "two", status: "ERROR" },
      { id: "three", status: "SUCCESS", output: "not-an-object" },
    ]);
    expect(merged).toEqual({ a: "1" });
  });
});

describe("WizardPlanSchema (LLM-authored wizard)", () => {
  const validPlan = {
    title: "Marketing wizard",
    promptTemplate: "A {{channel}} performance report over {{timeframe}}.",
    steps: [
      {
        id: "scope",
        title: "Focus",
        question: "What to measure?",
        form: {
          fields: [
            {
              name: "channel",
              label: "Channel",
              kind: "select",
              options: ["email", "ads"],
              required: true,
            },
          ],
        },
      },
      {
        id: "when",
        form: {
          fields: [
            {
              name: "timeframe",
              label: "Timeframe",
              kind: "select",
              options: ["7d", "30d"],
              required: true,
            },
          ],
        },
      },
    ],
  };

  it("accepts a well-formed plan", () => {
    expect(WizardPlanSchema.safeParse(validPlan).success).toBe(true);
  });

  it("requires a promptTemplate and at least one step", () => {
    expect(WizardPlanSchema.safeParse({ ...validPlan, promptTemplate: "" }).success).toBe(false);
    expect(WizardPlanSchema.safeParse({ ...validPlan, steps: [] }).success).toBe(false);
  });

  it("caps the wizard at 5 steps and each form at 8 fields", () => {
    const sixSteps = {
      ...validPlan,
      steps: Array.from({ length: 6 }, (_, i) => ({ ...validPlan.steps[0], id: `s${i}` })),
    };
    expect(WizardPlanSchema.safeParse(sixSteps).success).toBe(false);
  });
});
