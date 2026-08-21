import { describe, expect, it, vi } from "vitest";
import type { Catalog } from "./i18n.js";
import {
  type LocalizedValue,
  isLocalizedValue,
  keyOf,
  lookupKeyOf,
  messageOf,
  resolveLocalized,
  withMessage,
} from "./localized.js";

const revenue: LocalizedValue = {
  kind: "localized",
  key: "dashboard.revenue",
  defaultMessage: "Revenue",
};

const from =
  (catalogs: Record<string, Catalog>) =>
  (locale: string): Catalog | undefined =>
    catalogs[locale];

describe("recognising a message", () => {
  it("accepts the structured form and rejects near-misses", () => {
    expect(isLocalizedValue(revenue)).toBe(true);
    expect(isLocalizedValue("Revenue")).toBe(false);
    expect(isLocalizedValue(null)).toBe(false);
    expect(isLocalizedValue({ kind: "localized", key: "k" })).toBe(false);
    expect(isLocalizedValue({ key: "k", defaultMessage: "m" })).toBe(false);
  });
});

describe("reading either form", () => {
  it("gives the source text, never the key", () => {
    expect(messageOf(revenue)).toBe("Revenue");
    expect(messageOf("Revenue")).toBe("Revenue");
  });

  it("looks a bare string up by its own text, so one catalogue serves both", () => {
    expect(lookupKeyOf(revenue)).toBe("dashboard.revenue");
    expect(lookupKeyOf("Revenue")).toBe("Revenue");
  });

  it("reports a key only where one exists", () => {
    expect(keyOf(revenue)).toBe("dashboard.revenue");
    expect(keyOf("Revenue")).toBeUndefined();
  });

  it("replaces text while keeping identity", () => {
    expect(withMessage(revenue, "Umsatz")).toEqual({ ...revenue, defaultMessage: "Umsatz" });
    expect(withMessage("Revenue", "Umsatz")).toBe("Umsatz");
  });
});

describe("resolution (PRD §16)", () => {
  it("uses the requested locale when it has the key", () => {
    const r = resolveLocalized(revenue, "de", from({ de: { "dashboard.revenue": "Umsatz" } }));
    expect(r).toEqual({ text: "Umsatz", from: "de" });
  });

  it("falls back down the language chain", () => {
    // de-CH has no catalogue of its own; plain de does.
    const r = resolveLocalized(revenue, "de-CH", from({ de: { "dashboard.revenue": "Umsatz" } }));
    expect(r.text).toBe("Umsatz");
    expect(r.from).toBe("de");
    expect(r.fallback).toBe("resource-missing");
  });

  it("tries the application default before giving up", () => {
    const r = resolveLocalized(
      revenue,
      "fr",
      from({ "en-GB": { "dashboard.revenue": "Turnover" } }),
      {
        defaultLocale: "en-GB",
      }
    );
    expect(r.text).toBe("Turnover");
    expect(r.from).toBe("en-GB");
  });

  it("ends at the Blueprint's own words, and says why", () => {
    const r = resolveLocalized(revenue, "de", from({}));
    expect(r.text).toBe("Revenue");
    expect(r.from).toBeUndefined();
    expect(r.fallback).toBe("resource-missing");
  });

  it("distinguishes a missing catalogue from a missing key", () => {
    expect(resolveLocalized(revenue, "de", from({ de: {} })).fallback).toBe("key-missing");
    expect(
      resolveLocalized(revenue, "de", from({ de: { "dashboard.revenue": "" } })).fallback
    ).toBe("key-empty");
  });

  it("NEVER shows a reader the key", () => {
    // Invariant 4. The whole reason defaultMessage is mandatory.
    const cases: Record<string, Catalog>[] = [{}, { de: {} }, { de: { "dashboard.revenue": "" } }];
    for (const catalogs of cases) {
      const r = resolveLocalized(revenue, "de", from(catalogs));
      expect(r.text).toBe("Revenue");
      expect(r.text).not.toContain("dashboard.revenue");
    }
  });

  it("resolves a bare string through the same path", () => {
    const r = resolveLocalized("Revenue", "de", from({ de: { Revenue: "Umsatz" } }));
    expect(r.text).toBe("Umsatz");
    expect(resolveLocalized("Revenue", "de", from({})).text).toBe("Revenue");
  });
});

describe("parameters and plurals", () => {
  const summary: LocalizedValue = {
    kind: "localized",
    key: "orders.summary",
    defaultMessage: "{count, plural, =0 {No orders} =1 {One order} other {# orders}}",
  };

  it("pluralizes in the target language", () => {
    const de = {
      "orders.summary": "{count, plural, =0 {Keine} one {Eine Bestellung} other {# Bestellungen}}",
    };
    expect(resolveLocalized(summary, "de", from({ de }), { params: { count: 3 } }).text).toBe(
      "3 Bestellungen"
    );
    expect(resolveLocalized(summary, "de", from({ de }), { params: { count: 1 } }).text).toBe(
      "Eine Bestellung"
    );
  });

  it("pluralizes the defaultMessage too, when nothing is translated", () => {
    expect(resolveLocalized(summary, "de", from({}), { params: { count: 0 } }).text).toBe(
      "No orders"
    );
    expect(resolveLocalized(summary, "de", from({}), { params: { count: 7 } }).text).toBe(
      "7 orders"
    );
  });

  it("falls back past a translation whose ICU is broken", () => {
    // A translator can ship syntactically invalid ICU. A reader should get
    // working English, not "{count, plural" — and the issue should be reported.
    const onIssue = vi.fn();
    const de = { "orders.summary": "{count, plural, other {# Bestellungen" };
    const r = resolveLocalized(summary, "de", from({ de }), { params: { count: 2 }, onIssue });
    expect(r.text).toBe("2 orders");
    expect(r.fallback).toBe("invalid-message");
    expect(onIssue).toHaveBeenCalled();
  });
});
