import { describe, expect, it } from "vitest";
import { fallbackChain, negotiateLocale, parseAcceptLanguage } from "./negotiate.js";

describe("fallbackChain", () => {
  it("truncates subtags, most specific first", () => {
    expect(fallbackChain("zh-Hant-TW")).toEqual(["zh-hant-tw", "zh-hant", "zh"]);
  });

  it("normalises underscores and case", () => {
    expect(fallbackChain("pt_BR")).toEqual(["pt-br", "pt"]);
  });
});

describe("negotiateLocale", () => {
  const available = ["en", "de", "fr", "pt-BR"];

  it("prefers an exact match", () => {
    expect(negotiateLocale(["de"], available)).toBe("de");
  });

  it("returns the tag as the catalogue spells it", () => {
    expect(negotiateLocale(["pt-br"], available)).toBe("pt-BR");
  });

  it("exhausts every preference at full specificity before truncating any", () => {
    // de-AT could truncate to de, but fr is an exact match and ranked second — a
    // browser negotiates the same way, and truncating too eagerly would pick de.
    expect(negotiateLocale(["de-AT", "fr"], ["fr", "de"])).toBe("fr");
  });

  it("truncates when nothing matches exactly", () => {
    expect(negotiateLocale(["de-AT"], available)).toBe("de");
  });

  it("widens to a more specific available locale when only the base was asked for", () => {
    expect(negotiateLocale(["pt"], available)).toBe("pt-BR");
  });

  it("falls back to English when nothing is close", () => {
    expect(negotiateLocale(["ja"], available)).toBe("en");
  });

  it("falls back to English for an empty preference list", () => {
    expect(negotiateLocale([], available)).toBe("en");
  });
});

describe("parseAcceptLanguage", () => {
  it("orders by q, highest first", () => {
    expect(parseAcceptLanguage("fr;q=0.5, de, en;q=0.8")).toEqual(["de", "en", "fr"]);
  });

  it("drops the wildcard and zero-weighted tags", () => {
    expect(parseAcceptLanguage("de, *;q=0.5, fr;q=0")).toEqual(["de"]);
  });

  it("survives a missing or malformed header", () => {
    expect(parseAcceptLanguage(undefined)).toEqual([]);
    expect(parseAcceptLanguage("")).toEqual([]);
    expect(parseAcceptLanguage(";;;")).toEqual([]);
  });
});
