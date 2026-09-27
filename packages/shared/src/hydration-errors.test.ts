import { describe, expect, it } from "vitest";
import { hydrationErrorFor, hydrationErrorText } from "./hydration-errors.js";

describe("hydration error text", () => {
  const de = (k: string) => `[de] ${k}`;

  it("a drift waiting for a repair reads neutrally, in the reader's language", () => {
    for (const code of ["schema-drift", "output-contract-drift", "reshape-failed"])
      expect(hydrationErrorFor({ errorCode: code, error: 'handle "OPQ_001": x' }, de)).toBe(
        "[de] This widget's data is temporarily unavailable"
      );
  });

  it("every public code has a catalogue text; unknown codes fall back by prefix", () => {
    expect(hydrationErrorText("upstream-empty")).toBe("No data");
    expect(hydrationErrorText("tool-timeout")).toBe("This widget's data source did not answer");
    expect(hydrationErrorText("something-new")).toBe("This widget could not be loaded");
    expect(hydrationErrorText("constructor")).toBe("This widget could not be loaded");
  });

  it("without a code, the server's text loses loom-ui's opaque handle prefix", () => {
    expect(hydrationErrorFor({ error: 'handle "OPQ_001": a tool call failed' }, de)).toBe(
      "a tool call failed"
    );
    expect(hydrationErrorFor({}, de)).toBe("[de] This widget could not be loaded");
  });
});
