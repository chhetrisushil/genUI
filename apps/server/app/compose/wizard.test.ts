import { describe, expect, it } from "vitest";
import type { FormSpec } from "@genui/shared";
import { WorkflowSpecSchema } from "./workflow";
import { type WizardStep, collectWizardValues, wizardSpec } from "./wizard";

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
