import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type LocaleContext,
  type SemanticFormat,
  type SemanticFormatIssue,
  formatSemantic,
  isRtlLanguage,
  isSemanticType,
  localeContextFrom,
  onSemanticFormatIssue,
} from "./semantic.js";

const ctx = (locale: string, over: Partial<LocaleContext> = {}): LocaleContext =>
  localeContextFrom(locale, { timezone: "UTC", ...over });

const fmt = (value: unknown, format: SemanticFormat, locale: string, over = {}) =>
  formatSemantic(value as number, format, ctx(locale, over));

afterEach(() => onSemanticFormatIssue(undefined));

describe("localeContextFrom", () => {
  it("splits language and region, skipping a script subtag", () => {
    expect(localeContextFrom("zh-Hant-TW").language).toBe("zh");
    expect(localeContextFrom("zh-Hant-TW").region).toBe("TW");
    expect(localeContextFrom("de-DE").region).toBe("DE");
    expect(localeContextFrom("de").region).toBeUndefined();
  });

  it("resolves direction from the language", () => {
    expect(localeContextFrom("ar-SA").direction).toBe("rtl");
    expect(localeContextFrom("he").direction).toBe("rtl");
    expect(localeContextFrom("de-DE").direction).toBe("ltr");
  });

  it("always has a timezone, because a locale tag does not carry one", () => {
    expect(localeContextFrom("en-US").timezone).not.toBe("");
  });

  it("does not let an explicitly-undefined override erase a computed default", () => {
    // Trivially produced by `{ timezone: maybe?.tz }`, and it used to yield
    // `timezone: undefined`, which Intl rejects.
    const c = localeContextFrom("en-US", { timezone: undefined, direction: undefined });
    expect(c.timezone).not.toBeUndefined();
    expect(c.direction).toBe("ltr");
  });
});

describe("numbers", () => {
  it("groups digits the way the reader expects", () => {
    expect(fmt(1234567.89, { semanticType: "number" }, "en-US")).toBe("1,234,567.89");
    expect(fmt(1234567.89, { semanticType: "number" }, "de-DE")).toBe("1.234.567,89");
  });

  it("compacts in the reader's language, not with English suffixes", () => {
    const f: SemanticFormat = { semanticType: "number", notation: "compact" };
    expect(fmt(1_200_000, f, "en-US")).toMatch(/1\.2M/);
    // The bug this whole slice exists to fix: German is "Mio.", never "M".
    expect(fmt(1_200_000, f, "de-DE")).toMatch(/Mio/);
  });

  it("rounds integers away", () => {
    expect(fmt(1234.6, { semanticType: "integer" }, "en-US")).toBe("1,235");
  });
});

describe("currency", () => {
  it("keeps the data's currency and localizes only its presentation", () => {
    const f: SemanticFormat = { semanticType: "currency", currency: "USD" };
    // Same dollars in both — a German reader gets German grouping, not euros.
    expect(fmt(1234.5, f, "en-US")).toBe("$1,234.50");
    const de = fmt(1234.5, f, "de-DE");
    expect(de).toContain("1.234,50");
    expect(de).toContain("$");
  });

  it("falls back to the reader's currency only when the data declines to say", () => {
    expect(fmt(10, { semanticType: "currency" }, "en-US", { currency: "EUR" })).toContain("€");
  });

  it("degrades to a plain number when neither names a currency", () => {
    expect(fmt(10, { semanticType: "currency" }, "en-US")).toBe("10");
  });
});

describe("percentage", () => {
  it("treats the value as percentage points, not a fraction", () => {
    // 12.5 means 12.5%. Intl multiplies by 100, so a naive pass-through would
    // render 1,250% — a silent 100x on every delta in the product.
    expect(fmt(12.5, { semanticType: "percentage" }, "en-US")).toBe("12.5%");
    expect(fmt(12.5, { semanticType: "percentage" }, "de-DE")).toContain("12,5");
  });
});

describe("dates", () => {
  const iso = "2026-03-14T15:09:00.000Z";

  it("orders the parts the way the locale does", () => {
    const f: SemanticFormat = { semanticType: "date", dateStyle: "short" };
    expect(fmt(iso, f, "en-US")).toBe("3/14/26");
    expect(fmt(iso, f, "de-DE")).toBe("14.03.26");
  });

  it("renders the instant in the reader's timezone", () => {
    const f: SemanticFormat = { semanticType: "time", timeStyle: "short" };
    // Same instant, two readers, two clock times.
    expect(fmt(iso, f, "en-US", { timezone: "UTC" })).toMatch(/3:09/);
    expect(fmt(iso, f, "en-US", { timezone: "America/Los_Angeles" })).toMatch(/8:09/);
  });

  it("accepts a Date as readily as an ISO string", () => {
    const f: SemanticFormat = { semanticType: "date", dateStyle: "short" };
    expect(fmt(new Date(iso), f, "en-US")).toBe("3/14/26");
  });
});

describe("duration", () => {
  it("composes the two largest units, localized", () => {
    const f: SemanticFormat = { semanticType: "duration" };
    expect(fmt(90 * 60_000, f, "en-US")).toMatch(/1 hr.*30 min/);
    expect(fmt(5_000, f, "en-US")).toMatch(/5 sec/);
  });

  it("keeps the sign", () => {
    expect(fmt(-5_000, { semanticType: "duration" }, "en-US")).toMatch(/^-/);
  });
});

describe("region, country and language names", () => {
  it("names them in the reader's language", () => {
    expect(fmt("DE", { semanticType: "country" }, "en-US")).toBe("Germany");
    expect(fmt("DE", { semanticType: "country" }, "de-DE")).toBe("Deutschland");
    expect(fmt("fr", { semanticType: "language" }, "en-US")).toBe("French");
  });

  it("shows the code when there is no name for it", () => {
    // "QQ" is unassigned. ("ZZ" is NOT a good probe — CLDR defines it as the
    // "Unknown Region", so it has a real name in every locale.)
    expect(fmt("QQ", { semanticType: "region" }, "en-US")).toBe("QQ");
  });
});

describe("units", () => {
  it("formats with the locale's unit conventions", () => {
    const f: SemanticFormat = { semanticType: "unit", unit: "kilometer-per-hour" };
    expect(fmt(88, f, "en-US")).toMatch(/88 km\/h/);
  });
});

describe("failure is always cosmetic, never fatal", () => {
  it("returns a readable string instead of throwing on a bad value", () => {
    expect(fmt("not a number", { semanticType: "number" }, "en-US")).toBe("not a number");
    expect(fmt("nonsense", { semanticType: "date" }, "en-US")).toBe("nonsense");
  });

  it("returns empty for absent values rather than 'null'", () => {
    expect(fmt(null, { semanticType: "number" }, "en-US")).toBe("");
    expect(fmt(undefined, { semanticType: "currency", currency: "USD" }, "en-US")).toBe("");
  });

  it("survives a unit format with no unit", () => {
    expect(fmt(5, { semanticType: "unit" }, "en-US")).toBe("5");
  });

  it("reports what it could not format", () => {
    const issues: SemanticFormatIssue[] = [];
    onSemanticFormatIssue((i) => issues.push(i));
    fmt("oops", { semanticType: "number" }, "de-DE");
    expect(issues.map((i) => i.reason)).toContain("invalid-value");
    expect(issues[0].locale).toBe("de-DE");
  });

  it("does not let a broken observer break a render", () => {
    onSemanticFormatIssue(() => {
      throw new Error("observer exploded");
    });
    expect(() => fmt("oops", { semanticType: "number" }, "en-US")).not.toThrow();
  });
});

describe("memoization", () => {
  it("builds one Intl formatter for many identical calls", () => {
    const spy = vi.spyOn(Intl, "NumberFormat");
    const f: SemanticFormat = { semanticType: "number" };
    const c = ctx("en-CA"); // a locale the other tests do not warm
    for (let i = 0; i < 50; i++) formatSemantic(i, f, c);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    spy.mockRestore();
  });
});

describe("type guards", () => {
  it("recognises the declared set", () => {
    expect(isSemanticType("currency")).toBe(true);
    expect(isSemanticType("money")).toBe(false);
    expect(isRtlLanguage("ar")).toBe(true);
    expect(isRtlLanguage("en")).toBe(false);
  });
});
