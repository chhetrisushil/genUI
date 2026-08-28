import { describe, expect, it } from "vitest";
import {
  type AttemptTrace,
  type GenerationOutcome,
  generationStats,
  summarizeGeneration,
} from "./outcome";

const attempt = (over: Partial<AttemptTrace> = {}): AttemptTrace => ({
  parseRetried: false,
  planParsed: true,
  widgetsPlanned: 6,
  widgetsValidated: 6,
  diagnostics: [],
  ...over,
});

describe("summarizeGeneration", () => {
  it("calls a first-pass success clean", () => {
    const o = summarizeGeneration([attempt()]);
    expect(o.result).toBe("clean");
    expect(o.attempts).toBe(1);
    expect(o.widgetsKept).toBe(6);
  });

  // A dashboard that took two generations is a good result and an expensive
  // one. Folding it into "clean" hides the entire cost of a prompt regression:
  // the success rate would not move while token spend doubled.
  it("separates a retried success from a clean one", () => {
    const o = summarizeGeneration([
      attempt({ widgetsValidated: 0, diagnostics: [{ kind: "unknownTool", componentId: "a" }] }),
      attempt(),
    ]);
    expect(o.result).toBe("retried");
    expect(o.attempts).toBe(2);
    expect(o.widgetsKept).toBe(6);
    // The failure that caused the retry is still counted — that is the signal
    // saying WHICH gate the model keeps tripping.
    expect(o.failureKinds).toEqual(["unknownTool"]);
  });

  // The reason this module exists: before it, this case was indistinguishable
  // from a clean success at every level above the flow.
  it("counts a partial result and the widgets it cost", () => {
    const o = summarizeGeneration([
      attempt({ widgetsValidated: 0, diagnostics: [{ kind: "unknownTool" }] }),
      attempt({
        widgetsPlanned: 6,
        widgetsValidated: 4,
        diagnostics: [
          { kind: "unknownTool", componentId: "a" },
          { kind: "invalidCanonicalShape", componentId: "b" },
        ],
      }),
    ]);
    expect(o.result).toBe("partial");
    expect(o.widgetsPlanned).toBe(6);
    expect(o.widgetsKept).toBe(4);
    expect(o.failureKinds).toEqual(["invalidCanonicalShape", "unknownTool"]);
  });

  it("calls it failed when nothing validated", () => {
    const o = summarizeGeneration([
      attempt({ widgetsValidated: 0, diagnostics: [{ kind: "toolCallFailed" }] }),
      attempt({ widgetsValidated: 0, diagnostics: [{ kind: "toolCallFailed" }] }),
    ]);
    expect(o.result).toBe("failed");
    expect(o.widgetsKept).toBe(0);
  });

  it("calls it failed when no plan ever parsed", () => {
    const o = summarizeGeneration([
      attempt({ planParsed: false, parseRetried: true, widgetsPlanned: 0, widgetsValidated: 0 }),
      attempt({ planParsed: false, parseRetried: true, widgetsPlanned: 0, widgetsValidated: 0 }),
    ]);
    expect(o.result).toBe("failed");
    expect(o.parseRetries).toBe(2);
    expect(o.widgetsPlanned).toBe(0);
  });

  // Failing to produce the CONTRACT and producing a well-formed plan that does
  // not work are different problems with different fixes — a schema/prompt
  // problem versus a grounding one — so they are counted apart.
  it("counts parse retries apart from validation retries", () => {
    const o = summarizeGeneration([attempt({ parseRetried: true })]);
    expect(o.result).toBe("clean");
    expect(o.parseRetries).toBe(1);
    expect(o.attempts).toBe(1);
  });

  it("deduplicates and sorts failure kinds for stable comparison", () => {
    const o = summarizeGeneration([
      attempt({
        widgetsValidated: 0,
        diagnostics: [
          { kind: "unknownTool", componentId: "a" },
          { kind: "unknownTool", componentId: "b" },
          { kind: "reshapeCrashed", componentId: "c" },
        ],
      }),
    ]);
    expect(o.failureKinds).toEqual(["reshapeCrashed", "unknownTool"]);
  });

  it("survives an empty trace", () => {
    expect(summarizeGeneration([]).result).toBe("failed");
  });
});

describe("generationStats", () => {
  const outcome = (over: Partial<GenerationOutcome> = {}): GenerationOutcome => ({
    result: "clean",
    attempts: 1,
    parseRetries: 0,
    widgetsPlanned: 5,
    widgetsKept: 5,
    failureKinds: [],
    ...over,
  });

  it("reports a rate per result", () => {
    const s = generationStats([
      outcome(),
      outcome(),
      outcome({ result: "partial", widgetsKept: 3, failureKinds: ["unknownTool"] }),
      outcome({ result: "failed", widgetsKept: 0, failureKinds: ["toolCallFailed"] }),
    ]);
    expect(s.total).toBe(4);
    expect(s.rates.clean).toBe(0.5);
    expect(s.rates.partial).toBe(0.25);
    expect(s.rates.failed).toBe(0.25);
    expect(s.rates.retried).toBe(0);
  });

  // Weighted by widgets, not by dashboard: dropping one widget from a
  // ten-widget plan is not the same event as dropping four from a five-widget
  // one, and a per-dashboard rate would call them equal.
  it("weights the widget drop rate by widgets, not dashboards", () => {
    const s = generationStats([
      outcome({ widgetsPlanned: 10, widgetsKept: 9, result: "partial" }),
      outcome({ widgetsPlanned: 10, widgetsKept: 10 }),
    ]);
    expect(s.widgetDropRate).toBeCloseTo(1 / 20);
  });

  it("reports the share of generations tripping each failure kind", () => {
    const s = generationStats([
      outcome({ failureKinds: ["unknownTool"] }),
      outcome({ failureKinds: ["unknownTool", "reshapeCrashed"] }),
      outcome(),
      outcome(),
    ]);
    expect(s.failureRates.unknownTool).toBe(0.5);
    expect(s.failureRates.reshapeCrashed).toBe(0.25);
    // A kind nobody hit is absent rather than zero, so the report names only
    // what actually happened.
    expect(s.failureRates.toolCallFailed).toBeUndefined();
  });

  // An empty window is "no data", not "everything failed". Dividing by zero
  // here is what would turn a quiet weekend into a page.
  it("returns zeroes rather than NaN for an empty window", () => {
    const s = generationStats([]);
    expect(s.total).toBe(0);
    expect(s.rates.clean).toBe(0);
    expect(s.widgetDropRate).toBe(0);
    expect(s.meanParseRetries).toBe(0);
  });
});
