import { describe, expect, it } from "vitest";
import { type ClientFloor, checkMigratedVocabularyFloor } from "./presubmit.js";

const floor = (minSdkVersion: string): ClientFloor => ({ minSdkVersion, components: [] });

describe("checkMigratedVocabularyFloor", () => {
  it("passes when the recorded floor is below the deployed client's", () => {
    expect(checkMigratedVocabularyFloor({ minSdkVersion: "1.2.0" }, floor("1.10.0"))).toEqual({
      id: "vocabulary-floor",
      title: "Vocabulary floor vs client",
      status: "pass",
      detail: "All components render on the deployed client floor.",
    });
  });

  it("passes when the versions are equal (the floor is inclusive)", () => {
    expect(checkMigratedVocabularyFloor({ minSdkVersion: "2.0.0" }, floor("2.0.0")).status).toBe(
      "pass"
    );
    expect(checkMigratedVocabularyFloor({ minSdkVersion: "2" }, floor("2.0.0")).status).toBe(
      "pass"
    );
  });

  it("fails, with the retired check's wording, when the floor needs a newer SDK (numeric compare)", () => {
    expect(checkMigratedVocabularyFloor({ minSdkVersion: "1.10.0" }, floor("1.9.0"))).toEqual({
      id: "vocabulary-floor",
      title: "Vocabulary floor vs client",
      status: "fail",
      detail: "requires SDK ≥ 1.10.0 but the deployed client is 1.9.0",
    });
  });
});
