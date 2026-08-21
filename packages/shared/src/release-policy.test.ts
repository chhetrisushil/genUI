import { describe, expect, it } from "vitest";
import type { StringStatus } from "./localization-status.js";
import { evaluateRelease, parseReleasePolicy } from "./release-policy.js";

/** `translated` of `total` strings done, the rest falling back. */
function rows(translated: number, total: number): StringStatus[] {
  return Array.from({ length: total }, (_, i) => ({
    key: `k.${i}`,
    source: `Source ${i}`,
    rendered: i < translated ? `Übersetzt ${i}` : `Source ${i}`,
    state: i < translated ? ("translated" as const) : ("fallback" as const),
  }));
}

const statuses = (map: Record<string, StringStatus[]>) => new Map(Object.entries(map));

describe("gating a promotion on required locales", () => {
  it("allows it when every required locale is ready", () => {
    const result = evaluateRelease(statuses({ "de-DE": rows(100, 100) }), {
      requiredLocales: ["de-DE"],
    });
    expect(result.allowed).toBe(true);
    expect(result.blockers).toEqual([]);
  });

  it("blocks it when a required locale is behind, and says by how much", () => {
    const result = evaluateRelease(statuses({ "de-DE": rows(50, 100) }), {
      requiredLocales: ["de-DE"],
    });
    expect(result.allowed).toBe(false);
    expect(result.blockers[0]).toMatch(/de-DE is required and 50% translated \(needs 95%\)/);
  });

  it("blocks it when a required locale has no catalogue at all", () => {
    const result = evaluateRelease(statuses({}), { requiredLocales: ["ja-JP"] });
    expect(result.allowed).toBe(false);
    expect(result.blockers[0]).toMatch(/no catalogue/);
    expect(result.locales[0].readiness).toBe("missing");
  });

  it("never blocks on an optional locale, however far behind", () => {
    // §31: production may ship before an optional translation exists. That is
    // the whole point of a defaultMessage that always renders.
    const result = evaluateRelease(statuses({ "fr-FR": rows(0, 100) }), {
      requiredLocales: [],
      optionalLocales: ["fr-FR"],
    });
    expect(result.allowed).toBe(true);
    // Reported, though — invisible is not the same as acceptable.
    expect(result.locales.find((l) => l.locale === "fr-FR")).toMatchObject({
      required: false,
      readiness: "incomplete",
    });
  });
});

describe("the threshold", () => {
  it("defaults to 95%, not 100%", () => {
    // Demanding every last string means one late tooltip blocks a release, and
    // the predictable response is to stop requiring locales at all.
    expect(
      evaluateRelease(statuses({ de: rows(96, 100) }), { requiredLocales: ["de"] }).allowed
    ).toBe(true);
    expect(
      evaluateRelease(statuses({ de: rows(94, 100) }), { requiredLocales: ["de"] }).allowed
    ).toBe(false);
  });

  it("honours a stricter one", () => {
    expect(
      evaluateRelease(statuses({ de: rows(99, 100) }), {
        requiredLocales: ["de"],
        minimumCoverage: 1,
      }).allowed
    ).toBe(false);
  });
});

describe("edge cases that should not read as failures", () => {
  it("treats a locale with nothing to translate as ready", () => {
    // No work is outstanding. 0% would read as an outage.
    const result = evaluateRelease(statuses({ de: [] }), { requiredLocales: ["de"] });
    expect(result.allowed).toBe(true);
    expect(result.locales[0].coverage).toBe(1);
  });

  it("reports the worst-covered locale first", () => {
    const result = evaluateRelease(statuses({ de: rows(90, 100), fr: rows(10, 100) }), {
      requiredLocales: ["de", "fr"],
    });
    expect(result.locales[0].locale).toBe("fr");
  });

  it("names the strings still owed", () => {
    const result = evaluateRelease(statuses({ de: rows(1, 3) }), { requiredLocales: ["de"] });
    expect(result.locales[0].missingKeys).toEqual(["k.1", "k.2"]);
  });
});

describe("reading a policy file", () => {
  it("accepts a well-formed one", () => {
    expect(
      parseReleasePolicy({
        requiredLocales: ["en", "de-DE"],
        optionalLocales: ["fr-FR"],
        minimumCoverage: 0.9,
      })
    ).toEqual({
      requiredLocales: ["en", "de-DE"],
      optionalLocales: ["fr-FR"],
      minimumCoverage: 0.9,
    });
  });

  it("distinguishes no policy from a policy requiring nothing", () => {
    // Only the first should silently allow everything, and a file that names no
    // locales is much more likely to be a mistake than an intention.
    expect(parseReleasePolicy(undefined)).toBeUndefined();
    expect(parseReleasePolicy({})).toBeUndefined();
    expect(parseReleasePolicy({ requiredLocales: [] })).toBeUndefined();
  });

  it("ignores a nonsensical threshold rather than trusting it", () => {
    expect(
      parseReleasePolicy({ requiredLocales: ["de"], minimumCoverage: 5 })?.minimumCoverage
    ).toBeUndefined();
    expect(
      parseReleasePolicy({ requiredLocales: ["de"], minimumCoverage: -1 })?.minimumCoverage
    ).toBeUndefined();
  });

  it("drops non-string entries instead of carrying them into a path", () => {
    expect(parseReleasePolicy({ requiredLocales: ["de", 5, null] })).toEqual({
      requiredLocales: ["de"],
    });
  });
});
