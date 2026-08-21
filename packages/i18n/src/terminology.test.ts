import { describe, expect, it } from "vitest";
import { type LocaleResource, localizationEntry, localizationSpec } from "./spec.js";
import { type Glossary, checkTerminology, parseGlossary } from "./terminology.js";

const spec = localizationSpec("genui", [
  localizationEntry({ key: "a.rev", sourceMessage: "Revenue by region", context: "c" }),
  localizationEntry({ key: "a.brand", sourceMessage: "Powered by genUI", context: "c" }),
  localizationEntry({ key: "a.other", sourceMessage: "Stock levels", context: "c" }),
]);

const glossary: Glossary = {
  terms: [
    { source: "Revenue", translations: { "de-DE": "Umsatz" } },
    { source: "genUI", doNotTranslate: true, note: "product name" },
  ],
};

const resource = (messages: Record<string, string>): LocaleResource => ({
  namespace: "genui",
  locale: "de-DE",
  version: "1",
  messages,
});

describe("agreed terms", () => {
  it("is quiet when the translation uses the agreed word", () => {
    expect(checkTerminology(spec, resource({ "a.rev": "Umsatz nach Region" }), glossary)).toEqual(
      []
    );
  });

  it("flags a synonym, which is the drift nobody catches in review", () => {
    // "Erlös" is correct German. So is "Umsatz". The product now says two
    // things where it used to say one, and each string is right on its own.
    const findings = checkTerminology(spec, resource({ "a.rev": "Erlös nach Region" }), glossary);
    expect(findings).toHaveLength(1);
    expect(findings[0].detail).toMatch(/agreed to be "Umsatz"/);
  });

  it("accepts an inflected form, because German declines nouns", () => {
    // A checker stricter than the language would be wrong more often than the
    // translator, and would be switched off.
    expect(checkTerminology(spec, resource({ "a.rev": "Umsatzes nach Region" }), glossary)).toEqual(
      []
    );
  });

  it("ignores strings that never mentioned the term", () => {
    expect(checkTerminology(spec, resource({ "a.other": "Lagerbestände" }), glossary)).toEqual([]);
  });

  it("says nothing when the glossary has no entry for this locale", () => {
    const frOnly: Glossary = {
      terms: [{ source: "Revenue", translations: { "fr-FR": "Chiffre" } }],
    };
    expect(checkTerminology(spec, resource({ "a.rev": "Erlös nach Region" }), frOnly)).toEqual([]);
  });
});

describe("do-not-translate terms", () => {
  it("flags a product name that was translated away", () => {
    const findings = checkTerminology(
      spec,
      resource({ "a.brand": "Betrieben von GenBenutzer" }),
      glossary
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].detail).toMatch(/must not be translated \(product name\)/);
  });

  it("is quiet when it survived", () => {
    expect(
      checkTerminology(spec, resource({ "a.brand": "Betrieben von genUI" }), glossary)
    ).toEqual([]);
  });

  it("matches case-insensitively, since casing is not the point", () => {
    expect(
      checkTerminology(spec, resource({ "a.brand": "Betrieben von GenUI" }), glossary)
    ).toEqual([]);
  });
});

describe("reading a glossary file", () => {
  it("keeps usable entries and drops the rest", () => {
    expect(parseGlossary({ terms: [{ source: "Revenue" }, { note: "no source" }, null] })).toEqual({
      terms: [{ source: "Revenue" }],
    });
  });

  it("returns nothing rather than an empty glossary", () => {
    // So "no glossary configured" stays distinguishable from "configured, empty".
    expect(parseGlossary(undefined)).toBeUndefined();
    expect(parseGlossary({})).toBeUndefined();
    expect(parseGlossary({ terms: [] })).toBeUndefined();
  });
});
