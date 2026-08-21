import { describe, expect, it } from "vitest";
import { type LocaleResource, localizationEntry, localizationSpec, sourceHash } from "./spec.js";
import { stampSourceHashes, validateLocaleResource } from "./validate-resource.js";

const spec = localizationSpec("genui", [
  localizationEntry({ key: "a.greeting", sourceMessage: "Hello {name}", context: "c" }),
  localizationEntry({
    key: "a.orders",
    sourceMessage: "{count, plural, one {# order} other {# orders}}",
    context: "c",
  }),
  localizationEntry({ key: "a.export", sourceMessage: "Export", context: "c" }),
  localizationEntry({
    key: "a.header",
    sourceMessage: "Reorder threshold",
    context: "c",
    constraints: { maxLength: 20 },
  }),
]);

const resource = (messages: LocaleResource["messages"]): LocaleResource => ({
  namespace: "genui",
  locale: "de",
  version: "1",
  messages,
});

const errors = (r: ReturnType<typeof validateLocaleResource>) =>
  r.issues.filter((i) => i.severity === "error");

describe("a translation that would break at render time", () => {
  it("rejects unparseable ICU", () => {
    // Renders as its own source text to every reader of that language.
    const result = validateLocaleResource(
      spec,
      resource({ "a.orders": "{count, plural, other {# Bestellungen" })
    );
    expect(result.ok).toBe(false);
    expect(errors(result)[0].detail).toMatch(/malformed/);
  });

  it("rejects a dropped parameter", () => {
    // The sentence renders with a hole in it and nothing anywhere reports it.
    const result = validateLocaleResource(spec, resource({ "a.greeting": "Hallo" }));
    expect(result.ok).toBe(false);
    expect(errors(result)[0].detail).toMatch(/\{name\} is missing|"\{name\}" is missing/);
  });

  it("rejects an invented parameter", () => {
    // A translator working from a Spanish memory writes {nombre}; it renders as
    // the literal text "{nombre}".
    const result = validateLocaleResource(spec, resource({ "a.greeting": "Hola {nombre}" }));
    expect(result.ok).toBe(false);
    expect(errors(result).some((e) => e.detail.includes("render literally"))).toBe(true);
  });

  it("rejects a plural with no other arm", () => {
    // The case review cannot catch: a reviewer reading German sees a correct
    // German sentence. The missing arm is one German never uses.
    const result = validateLocaleResource(
      spec,
      resource({ "a.orders": "{count, plural, one {# Bestellung}}" })
    );
    expect(result.ok).toBe(false);
    expect(errors(result)[0].detail).toMatch(/"other" arm/);
  });

  it("accepts a correct translation", () => {
    const result = validateLocaleResource(
      spec,
      resource({
        "a.greeting": "Hallo {name}",
        "a.orders": "{count, plural, one {# Bestellung} other {# Bestellungen}}",
        "a.export": "Exportieren",
        "a.header": "Nachbestellen ab",
      })
    );
    expect(result.ok).toBe(true);
    expect(errors(result)).toEqual([]);
    expect(result.translated).toBe(4);
  });
});

describe("judgements left to a person", () => {
  it("warns rather than fails on a key the product has dropped", () => {
    // Refusing the whole file would make every string deletion a translator's
    // problem.
    const result = validateLocaleResource(spec, resource({ "a.retired": "Alt" }));
    expect(result.ok).toBe(true);
    expect(result.issues.some((i) => i.detail.includes("no longer"))).toBe(true);
  });

  it("warns on a translation identical to the English", () => {
    // Often correct ("Status", "OK"); sometimes a row pasted through untouched.
    const result = validateLocaleResource(spec, resource({ "a.header": "Reorder threshold" }));
    expect(result.ok).toBe(true);
    expect(result.issues.some((i) => i.detail.includes("identical to the English"))).toBe(true);
  });

  it("does not nag about a short word that legitimately does not change", () => {
    expect(
      validateLocaleResource(spec, resource({ "a.export": "Export" })).issues.some((i) =>
        i.detail.includes("identical")
      )
    ).toBe(false);
  });

  it("warns when a translation is longer than the slot has room for", () => {
    const result = validateLocaleResource(
      spec,
      resource({ "a.header": "Nachbestellungsschwellenwert für das Lager" })
    );
    expect(result.ok).toBe(true);
    expect(result.issues.some((i) => i.detail.includes("over the 20"))).toBe(true);
  });

  it("warns once about what is missing, not once per string", () => {
    // Listing 800 missing keys individually buries the six real errors.
    const result = validateLocaleResource(spec, resource({ "a.export": "Exportieren" }));
    const missing = result.issues.filter((i) => i.detail.includes("no translation yet"));
    expect(missing).toHaveLength(1);
    expect(missing[0].detail).toMatch(/3 of 4/);
  });

  it("treats a blank value as untranslated rather than as a defect", () => {
    const result = validateLocaleResource(spec, resource({ "a.export": "" }));
    expect(errors(result)).toEqual([]);
    expect(result.translated).toBe(0);
  });
});

describe("staleness", () => {
  it("warns when a translation answers an older source message", () => {
    const result = validateLocaleResource(
      spec,
      resource({ "a.export": { message: "Exportieren", sourceHash: sourceHash("Download") } })
    );
    expect(result.issues.some((i) => i.detail.includes("older source"))).toBe(true);
  });

  it("is quiet when the hash is current", () => {
    const result = validateLocaleResource(
      spec,
      resource({ "a.export": { message: "Exportieren", sourceHash: sourceHash("Export") } })
    );
    expect(result.issues.some((i) => i.detail.includes("older source"))).toBe(false);
  });
});

describe("stamping on import", () => {
  it("records what each translation was made against", () => {
    // Our bookkeeping, not the translator's: a field a person copies by hand is
    // one that will eventually be wrong.
    const stamped = stampSourceHashes(spec, resource({ "a.export": "Exportieren" }));
    expect(stamped.messages["a.export"]).toEqual({
      message: "Exportieren",
      sourceHash: sourceHash("Export"),
    });
  });

  it("leaves a key the spec does not know alone", () => {
    const stamped = stampSourceHashes(spec, resource({ "a.retired": "Alt" }));
    expect(stamped.messages["a.retired"]).toBe("Alt");
  });
});

describe("a draft is not a translation", () => {
  // The property that makes machine-assisted drafting safe by SHAPE rather than
  // by policy. A package handed back without being reviewed must install
  // NOTHING, rather than installing machine output that happens to parse.
  const drafted = resource({
    "a.export": { message: "Exportieren", draft: true },
    "a.greeting": { message: "Hallo {name}", draft: true },
  });

  it("does not count toward what is translated", () => {
    expect(validateLocaleResource(spec, drafted).translated).toBe(0);
  });

  it("is reported as still owed", () => {
    const missing = validateLocaleResource(spec, drafted).issues.find((i) =>
      i.detail.includes("no translation yet")
    );
    expect(missing?.detail).toMatch(/4 of 4/);
  });

  it("is not validated, because it is not claiming to be finished", () => {
    // A draft with a dropped parameter is a bad suggestion, not a defect to
    // block on — the translator is about to rewrite it either way.
    const bad = resource({ "a.greeting": { message: "Hallo", draft: true } });
    expect(validateLocaleResource(spec, bad).ok).toBe(true);
  });

  it("counts once the draft flag is removed", () => {
    // Which is what a translator reviewing it does.
    const reviewed = resource({ "a.export": { message: "Exportieren" } });
    expect(validateLocaleResource(spec, reviewed).translated).toBe(1);
  });
});
