import { localeContextFrom } from "@genui/i18n";
import { describe, expect, it } from "vitest";
import { contextRequirementsOf, localeContextArgs, needsLocaleContext } from "./context";

const ctx = localeContextFrom("de-DE", { timezone: "Europe/Berlin", currency: "EUR" });

describe("what a tool declares it needs", () => {
  it("reads the explicit extension", () => {
    expect(contextRequirementsOf({ "x-genui-context": { locale: true, timezone: true } })).toEqual({
      locale: true,
      timezone: true,
    });
  });

  it("takes a declared argument as the declaration it is", () => {
    // A tool that declares __locale as a property obviously wants it. Requiring
    // it to say so twice is the kind of redundancy that ends with one of the two
    // being wrong.
    expect(
      contextRequirementsOf({ type: "object", properties: { __locale: { type: "string" } } })
    ).toEqual({ locale: true });
  });

  it("asks for nothing when a tool said nothing", () => {
    expect(contextRequirementsOf({ type: "object", properties: { region: {} } })).toEqual({});
    expect(contextRequirementsOf(undefined)).toEqual({});
    expect(contextRequirementsOf("not a schema")).toEqual({});
  });

  it("does not treat a false flag as a request", () => {
    expect(contextRequirementsOf({ "x-genui-context": { locale: false } })).toEqual({});
  });
});

describe("what actually gets injected", () => {
  it("sends only what was asked for", () => {
    // An argument a strict schema does not declare is an ERROR, so widening every
    // call would break hydration for reasons nobody traces to localization.
    expect(localeContextArgs({ locale: true }, ctx)).toEqual({ __locale: "de-DE" });
    expect(localeContextArgs({ timezone: true }, ctx)).toEqual({
      __timezone: "Europe/Berlin",
    });
  });

  it("sends nothing at all for a tool that declared nothing", () => {
    expect(localeContextArgs({}, ctx)).toEqual({});
    expect(needsLocaleContext({})).toBe(false);
  });

  it("omits a currency the reader does not have rather than sending undefined", () => {
    const noCurrency = localeContextFrom("en-US", { timezone: "UTC" });
    expect(localeContextArgs({ currency: true }, noCurrency)).toEqual({});
  });

  it("sends all three when all three are declared", () => {
    expect(localeContextArgs({ locale: true, timezone: true, currency: true }, ctx)).toEqual({
      __locale: "de-DE",
      __timezone: "Europe/Berlin",
      __currency: "EUR",
    });
  });
});

describe("the line §24 draws", () => {
  it("passes context, never an instruction to translate", () => {
    // PRESENTATION localization is ours. A tool is told WHO is reading so it can
    // choose different rows or a different currency — it is never asked for
    // German words, and nothing would use them if it returned any, because the
    // projection translates from the catalogue.
    const args = localeContextArgs({ locale: true, currency: true }, ctx);
    expect(Object.keys(args).every((k) => k.startsWith("__"))).toBe(true);
    // Nothing here is a verb.
    expect(JSON.stringify(args)).not.toMatch(/translat|localiz/i);
  });
});
